/**
 * 【功能定义】本机只读 Trace 日志服务：按工作区规范路径 SHA-256 指纹与会话原生 `nativeSessionId`
 *           安全读取 Schema v2 轨迹文件，并在文件增长时向订阅端增量推送最新快照。
 * 【安全与资源边界】
 * 1. 严格校验所有日志路径必须位于注入的 `traceRootDir` 真实目录边界之内，使用 `O_NOFOLLOW` 拒绝符号链接越界；
 * 2. 单文件上限 64 MiB、总读取预算 128 MiB、文件数上限 256 个、单会话 Span 上限 100,000 条，防止大日志导致 OOM；
 * 3. 严格按 `record.nativeSessionId` 过滤 `session_id`，未绑定原生会话时直接返回空列表，绝不串入同目录其它会话日志。
 */
import { createHash } from "node:crypto"
import { constants as fsConstants } from "node:fs"
import { open, readdir, realpath, stat } from "node:fs/promises"
import { isAbsolute, join, relative, sep } from "node:path"
import {
  localError,
  localOk,
  type LocalIdentityProvider,
  type LocalResult,
  type TraceLoadResult,
} from "../contracts/index.js"
import type { LocalConversationStore } from "../storage/local-conversation-store.js"
import { TraceLogParser } from "./parser.js"

export const MAX_TRACE_SINGLE_FILE_BYTES = 64 * 1024 * 1024
export const MAX_TRACE_TOTAL_READ_BYTES = 128 * 1024 * 1024
export const MAX_TRACE_FILES_PER_WORKSPACE = 256
export const MAX_TRACE_SPANS_PER_SESSION = 100_000

const TRACE_FILE_PATTERN = /^Trace-log-.*\.jsonl$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function isInsideRoot(candidate: string, root: string): boolean {
  const rel = relative(root, candidate)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`))
}

/** 计算与 Agent 持久化层一致的工作区真实路径 SHA-256 指纹。 */
export async function computeWorkspaceTraceFingerprint(workspacePath: string): Promise<string> {
  const resolved = await realpath(workspacePath)
  return createHash("sha256").update(resolved, "utf8").digest("hex")
}

async function readBoundedRegularFile(filePath: string, canonicalRoot: string, maxBytes: number): Promise<string> {
  const canonicalFile = await realpath(filePath)
  if (!isInsideRoot(canonicalFile, canonicalRoot)) {
    throw new Error("TRACE_PATH_OUTSIDE_ROOT")
  }
  const openFlags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0)
  const handle = await open(canonicalFile, openFlags)
  try {
    const fileStat = await handle.stat()
    if (!fileStat.isFile()) {
      throw new Error("TRACE_TARGET_NOT_REGULAR_FILE")
    }
    if (fileStat.size > maxBytes) {
      throw Object.assign(new Error("单个轨迹日志文件超过 64 MiB 安全上限。"), { code: "TRACE_FILE_TOO_LARGE" })
    }
    if (fileStat.size === 0) return ""
    const buffer = Buffer.allocUnsafe(fileStat.size)
    let offset = 0
    while (offset < fileStat.size) {
      const { bytesRead } = await handle.read(buffer, offset, fileStat.size - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    return buffer.subarray(0, offset).toString("utf8")
  } finally {
    await handle.close()
  }
}

export interface LocalTraceServiceOptions {
  readonly traceRootDir?: string | null
  readonly identity: LocalIdentityProvider
  readonly localConversations: LocalConversationStore
  readonly pollIntervalMs?: number
  readonly maxSingleFileBytes?: number
  readonly maxTotalBytes?: number
  readonly maxSpans?: number
}

type WatchedConversation = {
  accountId: string
  conversationId: string
  lastSignature: string
}

export class LocalTraceService {
  readonly #traceRootDir: string | null
  readonly #identity: LocalIdentityProvider
  readonly #localConversations: LocalConversationStore
  readonly #pollIntervalMs: number
  readonly #maxSingleFileBytes: number
  readonly #maxTotalBytes: number
  readonly #maxSpans: number
  readonly #listeners = new Set<(payload: TraceLoadResult) => void>()
  readonly #watched = new Map<string, WatchedConversation>()
  #timer: ReturnType<typeof setInterval> | null = null
  #polling = false

  constructor(options: LocalTraceServiceOptions) {
    this.#traceRootDir = options.traceRootDir?.trim() || null
    this.#identity = options.identity
    this.#localConversations = options.localConversations
    this.#pollIntervalMs = options.pollIntervalMs ?? 800
    this.#maxSingleFileBytes = options.maxSingleFileBytes ?? MAX_TRACE_SINGLE_FILE_BYTES
    this.#maxTotalBytes = options.maxTotalBytes ?? MAX_TRACE_TOTAL_READ_BYTES
    this.#maxSpans = options.maxSpans ?? MAX_TRACE_SPANS_PER_SESSION
  }

  subscribe(listener: (payload: TraceLoadResult) => void): () => void {
    this.#listeners.add(listener)
    this.#ensureTimer()
    return () => {
      this.#listeners.delete(listener)
      if (this.#listeners.size === 0) {
        this.#stopTimer()
      }
    }
  }

  close(): void {
    this.#stopTimer()
    this.#watched.clear()
    this.#listeners.clear()
  }

  async loadConversationTrace(conversationId: string): Promise<LocalResult<TraceLoadResult>> {
    const login = this.#identity.personalIdentity()
    if (!login) return localError("AUTHENTICATION_REQUIRED", "请先登录后再读取执行轨迹。")
    if (!UUID_PATTERN.test(conversationId)) {
      return localError("INVALID_REQUEST", "会话标识无效。")
    }
    const result = await this.#loadForAccount(login.accountId, conversationId)
    if (result.ok) {
      const watchKey = `${login.accountId}:${conversationId}`
      const sig = result.value.signature
      this.#watched.set(watchKey, {
        accountId: login.accountId,
        conversationId,
        lastSignature: sig,
      })
      if (this.#watched.size > 16) {
        const oldestKey = this.#watched.keys().next().value
        if (oldestKey && oldestKey !== watchKey) this.#watched.delete(oldestKey)
      }
      this.#ensureTimer()
      return localOk(result.value.payload)
    }
    return result
  }

  async #loadForAccount(
    accountId: string,
    conversationId: string,
  ): Promise<LocalResult<{ readonly payload: TraceLoadResult; readonly signature: string }>> {
    const record = await this.#localConversations.getRecord(accountId, conversationId).catch(() => null)
    if (!record) {
      return localError("RESOURCE_NOT_FOUND", "本机会话不存在。")
    }
    const nativeSessionId = record.nativeSessionId?.trim() || null
    if (!this.#traceRootDir || !record.directoryPath || !nativeSessionId) {
      return localOk({
        payload: {
          conversationId,
          nativeSessionId,
          spans: [],
        },
        signature: `empty:${nativeSessionId ?? "none"}`,
      })
    }

    let canonicalRoot: string
    try {
      canonicalRoot = await realpath(this.#traceRootDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        return localOk({
          payload: {
            conversationId,
            nativeSessionId,
            spans: [],
          },
          signature: `noroot:${nativeSessionId}`,
        })
      }
      return localError("INTERNAL_ERROR", "无法访问本机轨迹日志根目录。")
    }

    let fingerprint: string
    try {
      fingerprint = await computeWorkspaceTraceFingerprint(record.directoryPath)
    } catch {
      return localOk({
        payload: {
          conversationId,
          nativeSessionId,
          spans: [],
          notice: "当前会话绑定的工作目录不可访问，无法定位轨迹日志。",
        },
        signature: `nodir:${nativeSessionId}`,
      })
    }

    const candidateDir = join(canonicalRoot, fingerprint)
    let canonicalWorkspaceTraceDir: string
    try {
      canonicalWorkspaceTraceDir = await realpath(candidateDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        return localOk({
          payload: {
            conversationId,
            nativeSessionId,
            spans: [],
          },
          signature: `nows:${nativeSessionId}`,
        })
      }
      return localError("INTERNAL_ERROR", "读取工作区轨迹目录失败。")
    }

    if (!isInsideRoot(canonicalWorkspaceTraceDir, canonicalRoot)) {
      return localError("PROJECT_FILE_DENIED", "拒绝读取越界的轨迹日志路径。")
    }

    const entries = await readdir(canonicalWorkspaceTraceDir, { withFileTypes: true }).catch(() => [])
    const traceFiles: { name: string; fullPath: string; mtimeMs: number; size: number }[] = []
    for (const entry of entries) {
      if (!entry.isFile() || !TRACE_FILE_PATTERN.test(entry.name)) continue
      const fullPath = join(canonicalWorkspaceTraceDir, entry.name)
      const info = await stat(fullPath).catch(() => null)
      if (!info || !info.isFile()) continue
      traceFiles.push({
        name: entry.name,
        fullPath,
        mtimeMs: info.mtimeMs,
        size: info.size,
      })
    }

    traceFiles.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name))
    const boundedFiles = traceFiles.length > MAX_TRACE_FILES_PER_WORKSPACE
      ? traceFiles.slice(traceFiles.length - MAX_TRACE_FILES_PER_WORKSPACE)
      : traceFiles

    const signature = `${nativeSessionId}|${boundedFiles.map(f => `${f.name}:${f.size}:${Math.round(f.mtimeMs)}`).join(",")}`
    const parser = new TraceLogParser({
      targetThreadId: nativeSessionId,
      maxSpans: this.#maxSpans,
    })

    let totalBytesRead = 0
    let truncated = traceFiles.length > MAX_TRACE_FILES_PER_WORKSPACE
    const notices: string[] = []

    // 从最新文件向前挑选总读取预算内的文件，再按时间正序送入解析器，确保长历史优先保留最新轨迹。
    const selectedFiles: typeof boundedFiles = []
    for (let idx = boundedFiles.length - 1; idx >= 0; idx -= 1) {
      const file = boundedFiles[idx]!
      if (file.size > this.#maxSingleFileBytes) {
        return localError(
          "PAYLOAD_TOO_LARGE",
          `轨迹日志文件 ${file.name} 超过 ${Math.round(this.#maxSingleFileBytes / (1024 * 1024))} MiB 单文件上限，已停止加载。`,
        )
      }
      if (totalBytesRead + file.size > this.#maxTotalBytes) {
        truncated = true
        notices.push("轨迹日志总大小超过单次读取上限，已仅加载最近日志分片。")
        break
      }
      totalBytesRead += file.size
      selectedFiles.push(file)
    }
    selectedFiles.reverse()

    for (const file of selectedFiles) {
      try {
        const text = await readBoundedRegularFile(file.fullPath, canonicalRoot, this.#maxSingleFileBytes)
        parser.feedChunk(text)
      } catch (error) {
        const code = (error as { code?: string } | null)?.code
        if (code === "TRACE_FILE_TOO_LARGE") {
          return localError("PAYLOAD_TOO_LARGE", `轨迹日志文件 ${file.name} 超过 64 MiB 安全上限。`)
        }
        return localError("PROJECT_FILE_DENIED", "轨迹日志文件校验未通过，已拒绝读取。")
      }
    }

    if (parser.truncated) {
      truncated = true
      notices.push(`当前会话轨迹节点数超过 ${this.#maxSpans.toLocaleString("en-US")} 条上限，已截断显示。`)
    }

    return localOk({
      payload: {
        conversationId,
        nativeSessionId,
        spans: parser.snapshot(),
        ...(truncated ? { truncated: true } : {}),
        ...(notices.length > 0 ? { notice: notices.join(" ") } : {}),
      },
      signature,
    })
  }

  #ensureTimer(): void {
    if (this.#timer || this.#listeners.size === 0 || this.#watched.size === 0) return
    this.#timer = setInterval(() => {
      void this.#pollWatched()
    }, this.#pollIntervalMs)
    this.#timer.unref?.()
  }

  #stopTimer(): void {
    if (!this.#timer) return
    clearInterval(this.#timer)
    this.#timer = null
  }

  async #pollWatched(): Promise<void> {
    if (this.#polling || this.#listeners.size === 0 || this.#watched.size === 0) return
    const currentLogin = this.#identity.personalIdentity()
    if (!currentLogin) return
    this.#polling = true
    try {
      for (const [key, item] of [...this.#watched.entries()]) {
        if (item.accountId !== currentLogin.accountId) {
          this.#watched.delete(key)
          continue
        }
        const res = await this.#loadForAccount(item.accountId, item.conversationId)
        if (!res.ok) continue
        if (res.value.signature !== item.lastSignature) {
          item.lastSignature = res.value.signature
          for (const listener of [...this.#listeners]) {
            try {
              listener(res.value.payload)
            } catch {
              // 忽略单个订阅方回调异常
            }
          }
        }
      }
    } finally {
      this.#polling = false
    }
  }
}
