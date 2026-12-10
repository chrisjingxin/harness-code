/**
 * 【功能定义】原设备只读 Git 状态与差异读取。
 * 【协作边界】仅对宿主登记的完整仓库根返回变更与差异；普通非 Git 目录及仓库子目录均平静降级为非 Git 状态。
 */
import type { Stats } from "node:fs"
import { lstat, open, readFile, readlink, realpath } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { digest, gitCommand, gitLine, gitRun, gitText } from "./git-command.js"
import { ProjectRoot, sameFileVersion, validRelativePath } from "./root.js"
import { ProjectServiceError } from "./types.js"
import type { ProjectGitDiff, ProjectGitFile, ProjectGitStatus } from "./types.js"

export const MAX_GIT_FILES = 1_000
const MAX_INDEX_BYTES = 32 * 1024 * 1024
const MAX_HASH_FILE_BYTES = 1024 * 1024
export const DIFF_LIMIT = 96 * 1024

export type GitRepository = { root: ProjectRoot; gitDir: string; commonDir: string; indexPath: string }
export type WorkingInput = { kind: "deleted" } | { kind: "file" | "symlink"; digest: string; executable: number }
export type GitInspection = {
  status: ProjectGitStatus
  branchRef: string | null
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT"
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (!missing(error)) throw error
    return false
  }
}

/** 仅当规范路径恰好是 Git 仓库顶层目录时视为 Git 仓库根，防止子目录误借上层仓库边界。 */
function gitProbe(deadline?: number): { timeout: number } {
  const timeout = deadline === undefined ? 3_000 : Math.min(3_000, deadline - Date.now())
  if (timeout < 1) throw new ProjectServiceError("git-unavailable", "探测 Git 工作树超时。")
  return { timeout }
}

export type GitProbeResult = {
  isGitRepository: boolean
  protectedPaths: string[]
  gitDir: string
  commonDir: string
  indexPath: string
}

const probeCache = new Map<string, { gitEntry: Stats | null; checkedAtMs: number; value: GitProbeResult }>()
const WORKING_INPUT_CACHE_LIMIT = 2_000
const workingInputCache = new Map<string, { stat: Stats; input: WorkingInput }>()
const lastInspectionCache = new Map<string, {
  inspection: GitInspection
  head: string | null
  branchRef: string | null
  indexDigest: string
  checkedPaths: Map<string, string>
}>()

export async function probeGitRoot(canonicalRoot: string, deadline?: number): Promise<GitProbeResult> {
  const dotGitPath = join(canonicalRoot, ".git")
  let curEntry: Stats | null = null
  try {
    curEntry = await lstat(dotGitPath)
  } catch (error) {
    if (!missing(error)) throw error
  }
  const cached = probeCache.get(canonicalRoot)
  const now = Date.now()
  if (cached) {
    if (curEntry && cached.gitEntry && sameFileVersion(cached.gitEntry, curEntry) && cached.gitEntry.isDirectory() === curEntry.isDirectory()) {
      return cached.value
    }
    if (!curEntry && !cached.gitEntry && now - cached.checkedAtMs < 2_000) {
      return cached.value
    }
  }

  const probe = await gitCommand(
    canonicalRoot,
    ["rev-parse", "--show-toplevel", "--path-format=absolute", "--absolute-git-dir", "--git-common-dir", "--git-path", "index"],
    gitProbe(deadline),
  )
  if (deadline !== undefined && probe.state === "interrupted") throw new ProjectServiceError("git-unavailable", "探测 Git 工作树超时。")
  if (probe.state !== "exited" || probe.code !== 0) {
    const value: GitProbeResult = { isGitRepository: false, protectedPaths: [], gitDir: "", commonDir: "", indexPath: "" }
    if (probeCache.size >= 64) probeCache.delete(probeCache.keys().next().value!)
    probeCache.set(canonicalRoot, { gitEntry: curEntry, checkedAtMs: now, value })
    return value
  }
  const lines = gitText(probe.stdout).split(/\r?\n/).filter(Boolean)
  const [topRaw, gitDirRaw, commonDirRaw, indexRaw] = lines
  const actualTop = topRaw ? await realpath(topRaw).catch(() => "") : ""
  if (actualTop !== canonicalRoot || !gitDirRaw || !commonDirRaw || !indexRaw) {
    const value: GitProbeResult = { isGitRepository: false, protectedPaths: [], gitDir: "", commonDir: "", indexPath: "" }
    if (probeCache.size >= 64) probeCache.delete(probeCache.keys().next().value!)
    probeCache.set(canonicalRoot, { gitEntry: curEntry, checkedAtMs: now, value })
    return value
  }
  const gitDir = resolve(canonicalRoot, gitDirRaw)
  const commonDir = resolve(canonicalRoot, commonDirRaw)
  const [canonicalGitDir, canonicalCommonDir] = await Promise.all([
    realpath(gitDir).catch(() => gitDir),
    realpath(commonDir).catch(() => commonDir),
  ])
  const protectedPaths = [...new Set([gitDir, canonicalGitDir, commonDir, canonicalCommonDir])]
  const value: GitProbeResult = {
    isGitRepository: true,
    protectedPaths,
    gitDir: canonicalGitDir,
    commonDir: canonicalCommonDir,
    indexPath: resolve(canonicalRoot, indexRaw),
  }
  if (probeCache.size >= 64) probeCache.delete(probeCache.keys().next().value!)
  probeCache.set(canonicalRoot, { gitEntry: curEntry, checkedAtMs: now, value })
  return value
}

export async function detectGitRoot(canonicalRoot: string, deadline?: number): Promise<{ isGitRepository: boolean; protectedPaths: string[] }> {
  const probed = await probeGitRoot(canonicalRoot, deadline)
  return { isGitRepository: probed.isGitRepository, protectedPaths: probed.protectedPaths }
}

/** 普通非 Git 文件夹或仓库子目录的平静降级状态。 */
export function nonGitStatus(): ProjectGitStatus {
  return {
    branch: null,
    head: null,
    files: [],
    snapshot: "non-git",
    upstream: null,
    blockedReason: "当前目录不是 Git 仓库，仅提供本地文件浏览；Git 写操作已暂缓。",
  }
}

export async function openRepository(root: ProjectRoot, deadline?: number): Promise<GitRepository | null> {
  await root.verify()
  const detected = await probeGitRoot(root.path, deadline)
  if (!detected.isGitRepository) return null
  await root.verify()
  return { root, gitDir: detected.gitDir, commonDir: detected.commonDir, indexPath: detected.indexPath }
}

async function readHead(repository: GitRepository): Promise<{ head: string | null; branchRef: string | null }> {
  try {
    const headRaw = (await readFile(resolve(repository.gitDir, "HEAD"), "utf8")).trim()
    if (headRaw.startsWith("ref:")) {
      const branchRef = headRaw.slice(4).trim()
      if (branchRef.startsWith("refs/") && validRelativePath(branchRef)) {
        try {
          const refVal = (await readFile(resolve(repository.commonDir, branchRef), "utf8")).trim()
          if (/^[0-9a-f]{40,64}$/i.test(refVal)) {
            return { head: refVal, branchRef }
          }
        } catch (error) {
          if (!missing(error)) throw error
        }
      }
      const headRes = await gitCommand(repository.root.path, ["rev-parse", "--verify", "--quiet", "HEAD"], { timeout: 3_000 })
      return {
        head: headRes.state === "exited" && headRes.code === 0 ? gitLine(headRes.stdout) : null,
        branchRef: branchRef || null,
      }
    }
    if (/^[0-9a-f]{40,64}$/i.test(headRaw)) {
      return { head: headRaw, branchRef: null }
    }
  } catch (error) {
    if (!missing(error)) throw error
  }
  const [headRes, branchRes] = await Promise.all([
    gitCommand(repository.root.path, ["rev-parse", "--verify", "--quiet", "HEAD"], { timeout: 3_000 }),
    gitCommand(repository.root.path, ["symbolic-ref", "--quiet", "HEAD"], { timeout: 3_000 }),
  ])
  return {
    head: headRes.state === "exited" && headRes.code === 0 ? gitLine(headRes.stdout) : null,
    branchRef: branchRes.state === "exited" && branchRes.code === 0 ? gitLine(branchRes.stdout) : null,
  }
}

async function indexDigest(path: string): Promise<string> {
  try {
    const handle = await open(path, "r")
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > MAX_INDEX_BYTES) {
        throw new ProjectServiceError("limit-exceeded", "Git 索引超出安全处理范围。")
      }
      const bytes = Buffer.alloc(info.size + 1)
      let used = 0
      while (used < bytes.length) {
        const { bytesRead } = await handle.read(bytes, used, bytes.length - used, used)
        if (!bytesRead) break
        used += bytesRead
      }
      if (used !== info.size || !sameFileVersion(info, await handle.stat()) || !sameFileVersion(info, await lstat(path))) {
        throw new ProjectServiceError("git-stale", "Git 索引已变化，请刷新。")
      }
      return digest(bytes.subarray(0, used))
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (missing(error)) return "empty"
    throw error
  }
}

const PATH_BATCH_SIZE = 200

async function readStages(
  repository: GitRepository,
  paths: readonly string[],
): Promise<Map<string, { mode: string; object: string; stage: string }[]>> {
  const stages = new Map<string, { mode: string; object: string; stage: string }[]>()
  if (paths.length === 0) return stages
  const chunks: string[][] = []
  for (let i = 0; i < paths.length; i += PATH_BATCH_SIZE) chunks.push(paths.slice(i, i + PATH_BATCH_SIZE))
  const outputs = await Promise.all(chunks.map(chunk =>
    gitRun(repository.root.path, ["ls-files", "--stage", "-z", "--", ...chunk]).then(gitText),
  ))
  for (const output of outputs) {
    for (const row of output.split("\0").filter(Boolean)) {
      const tab = row.indexOf("\t")
      const path = row.slice(tab + 1)
      const [mode, object, stage] = row.slice(0, tab).split(" ")
      if (tab < 0 || !mode || !object || !stage) throw new ProjectServiceError("git-failed", "Git 索引格式无效。")
      const item = { mode, object, stage }
      const previous = stages.get(path)
      if (previous) previous.push(item)
      else stages.set(path, [item])
    }
  }
  return stages
}

async function readBaseline(
  repository: GitRepository,
  head: string,
  paths: readonly string[],
): Promise<Map<string, string>> {
  const files = new Map<string, string>()
  if (paths.length === 0) return files
  const chunks: string[][] = []
  for (let i = 0; i < paths.length; i += PATH_BATCH_SIZE) chunks.push(paths.slice(i, i + PATH_BATCH_SIZE))
  const outputs = await Promise.all(chunks.map(chunk =>
    gitRun(repository.root.path, ["ls-tree", "-r", "-z", "--full-tree", head, "--", ...chunk]).then(gitText),
  ))
  for (const output of outputs) {
    for (const row of output.split("\0").filter(Boolean)) {
      const tab = row.indexOf("\t")
      files.set(row.slice(tab + 1), row.slice(0, tab))
    }
  }
  return files
}

/**
 * 从 `status --porcelain=v1 --branch -z` 的首条 `## ` 记录解析推送目标。
 * 与文件记录同一次调用返回，因此不存在缓存陈旧问题。
 * 分支名不允许含 `..`，所以 `...` 只能是最长匹配分隔符。
 */
function parseUpstreamHeader(raw: string, head: string | null): ProjectGitStatus["upstream"] {
  if (!head) return null
  const end = raw.indexOf("\0")
  const header = end < 0 ? raw : raw.slice(0, end)
  if (!header.startsWith("## ")) return null
  const body = header.slice(3)
  const separator = body.indexOf("...")
  if (separator < 0) return null
  const rest = body.slice(separator + 3)
  const track = / \[([^\]]*)\]$/.exec(rest)
  const name = track ? rest.slice(0, track.index) : rest
  const trackText = track?.[1] ?? ""
  // 上游引用已被删除时 rev-list 无法比较，与原实现的失败语义保持一致。
  if (trackText.includes("gone")) return null
  const slash = name.indexOf("/")
  if (slash <= 0) return null
  const ahead = /ahead (\d+)/.exec(trackText)
  const behind = /behind (\d+)/.exec(trackText)
  const aheadCount = ahead ? Number(ahead[1]) : 0
  const behindCount = behind ? Number(behind[1]) : 0
  if (!Number.isSafeInteger(aheadCount) || !Number.isSafeInteger(behindCount)) return null
  return { remote: name.slice(0, slash), branch: name.slice(slash + 1), ahead: aheadCount, behind: behindCount }
}

/** 按 Git 字面路径核对并采集文件版本摘要；超过 1 MiB 的大文件改用元数据摘要避免撑爆内存。 */
async function workingInput(repository: GitRepository, path: string): Promise<WorkingInput> {
  const { root, gitDir, commonDir } = repository
  const absolute = root.relativePath(path)
  const protectedPaths = [gitDir, commonDir]
  // 删除的文件可能连父目录也已消失，向上找到仍存在的父目录核对范围。
  let parent = dirname(absolute)
  while (!await exists(parent)) {
    if (parent === root.path) {
      await root.verify()
      throw new ProjectServiceError("root-changed", "登记的项目根已变化。")
    }
    parent = dirname(parent)
  }
  const actualParent = await realpath(parent)
  root.assertReadable(actualParent, protectedPaths)
  if (actualParent !== parent) throw new ProjectServiceError("outside-project", "Git 路径不能穿过目录链接。")
  let info
  try {
    info = await lstat(absolute)
  } catch (error) {
    if (missing(error)) return { kind: "deleted" }
    throw error
  }
  if (!info.isFile() && !info.isSymbolicLink()) {
    return { kind: "file", digest: digest(JSON.stringify(["special", info.mode, info.size, info.mtimeMs])), executable: 0 }
  }
  if (info.isSymbolicLink()) {
    const bytes = await readlink(absolute, { encoding: "buffer" })
    if (!sameFileVersion(info, await lstat(absolute)) || await realpath(parent) !== actualParent) {
      throw new ProjectServiceError("git-stale", "变更链接在检查期间变化，请刷新。")
    }
    return { kind: "symlink", digest: digest(bytes), executable: 0 }
  }
  if (info.size > MAX_HASH_FILE_BYTES) {
    return {
      kind: "file",
      digest: digest(JSON.stringify(["large", info.size, info.mtimeMs, info.ctimeMs])),
      executable: info.mode & 0o111,
    }
  }
  const cached = workingInputCache.get(absolute)
  if (cached && sameFileVersion(cached.stat, info) && cached.stat.mode === info.mode) {
    return cached.input
  }
  const bytes = await root.readRegular(absolute, info.size, protectedPaths, info)
  const result: WorkingInput = { kind: "file", digest: digest(bytes), executable: info.mode & 0o111 }
  if (workingInputCache.size >= WORKING_INPUT_CACHE_LIMIT) {
    workingInputCache.delete(workingInputCache.keys().next().value!)
  }
  workingInputCache.set(absolute, { stat: info, input: result })
  return result
}

function inputVersion(input: WorkingInput): string {
  return input.kind === "deleted" ? "deleted" : digest(JSON.stringify([input.kind, input.executable, input.digest]))
}

function parseChanges(raw: string): Omit<ProjectGitFile, "version">[] {
  const rows = raw.split("\0")
  const files: Omit<ProjectGitFile, "version">[] = []
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    if (!row) continue
    // `--branch` 追加的首条 `## ` 记录只描述分支与推送目标，不是变更文件。
    if (row.startsWith("## ")) continue
    const status = row.slice(0, 2)
    const path = row.slice(3)
    const oldPath = /[RC]/.test(status) ? rows[++index] : undefined
    if (!validRelativePath(path) || (/^[RC]|[RC]$/.test(status) && !oldPath)
      || (oldPath !== undefined && !validRelativePath(oldPath))) {
      throw new ProjectServiceError("invalid-path", "Git 变更含无法安全处理的路径。")
    }
    files.push({ status, path, ...(oldPath !== undefined ? { oldPath } : {}) })
    if (files.length >= MAX_GIT_FILES) break
  }
  return files
}

export async function inspect(repository: GitRepository): Promise<GitInspection> {
  const { root, gitDir, indexPath } = repository
  await root.verify()
  const [before, index, raw] = await Promise.all([
    readHead(repository),
    indexDigest(indexPath),
    gitRun(root.path, ["status", "--porcelain=v1", "--branch", "-z", "--untracked-files=all", "--ignore-submodules=none"]).then(gitText),
  ])
  const branch = before.branchRef?.startsWith("refs/heads/") ? before.branchRef.slice("refs/heads/".length) : null
  const upstream = parseUpstreamHeader(raw, before.head)
  const files = parseChanges(raw)
  const uniquePaths = new Set<string>()
  for (const file of files) {
    uniquePaths.add(file.path)
    if (file.oldPath !== undefined) uniquePaths.add(file.oldPath)
  }
  const pathList = [...uniquePaths]
  const [stages, baseline] = await Promise.all([
    readStages(repository, pathList),
    before.head && pathList.length ? readBaseline(repository, before.head, pathList) : Promise.resolve(new Map<string, string>()),
  ])
  const worktree = new Map<string, string>()
  const submodulePaths = new Set<string>()
  const regularPaths: string[] = []
  for (const path of pathList) {
    const isSubmodule = stages.get(path)?.some(item => item.mode === "160000") || baseline.get(path)?.startsWith("160000 ")
    if (isSubmodule) {
      submodulePaths.add(path)
      worktree.set(path, "submodule")
    } else {
      regularPaths.push(path)
    }
  }
  for (let offset = 0; offset < regularPaths.length; offset += 16) {
    const batch = regularPaths.slice(offset, offset + 16)
    const computed = await Promise.all(batch.map(async path => [path, inputVersion(await workingInput(repository, path))] as const))
    for (const [path, ver] of computed) worktree.set(path, ver)
  }
  const versions: ProjectGitFile[] = []
  for (const file of files) {
    const paths = file.oldPath === undefined ? [file.path] : [file.oldPath, file.path]
    const inputs = paths.map(path => [path, baseline.get(path), stages.get(path), worktree.get(path)])
    versions.push({ ...file, version: digest(JSON.stringify([file.status, inputs])) })
  }
  const [after, afterIndex] = await Promise.all([readHead(repository), indexDigest(indexPath)])
  if (after.head !== before.head || after.branchRef !== before.branchRef || afterIndex !== index) {
    throw new ProjectServiceError("git-stale", "Git 状态已变化，请刷新。")
  }
  await root.verify()
  const snapshot = digest(JSON.stringify([
    root.identity, gitDir, repository.commonDir, indexPath, before.branchRef, before.head, index, versions, upstream,
  ]))
  const inspection: GitInspection = {
    status: { branch, head: before.head, files: versions, snapshot, upstream, blockedReason: null },
    branchRef: before.branchRef,
  }
  if (lastInspectionCache.size >= 16) lastInspectionCache.delete(lastInspectionCache.keys().next().value!)
  lastInspectionCache.set(root.path, {
    inspection,
    head: before.head,
    branchRef: before.branchRef,
    indexDigest: index,
    checkedPaths: worktree,
  })
  return inspection
}

export async function readDiff(repository: GitRepository, snapshot: string, path: string): Promise<ProjectGitDiff> {
  const cached = lastInspectionCache.get(repository.root.path)
  let state: GitInspection
  let expectedHead: string | null
  let expectedBranchRef: string | null
  let expectedIndexDigest: string
  let checkedPaths: Map<string, string>

  if (cached && cached.inspection.status.snapshot === snapshot) {
    await repository.root.verify()
    const [curHead, curIndex] = await Promise.all([readHead(repository), indexDigest(repository.indexPath)])
    if (curHead.head !== cached.head || curHead.branchRef !== cached.branchRef || curIndex !== cached.indexDigest) {
      lastInspectionCache.delete(repository.root.path)
      throw new ProjectServiceError("git-stale", "文件、索引或分支已变化，请刷新后重新检查。")
    }
    state = cached.inspection
    expectedHead = cached.head
    expectedBranchRef = cached.branchRef
    expectedIndexDigest = cached.indexDigest
    checkedPaths = cached.checkedPaths
  } else {
    state = await inspect(repository)
    if (state.status.snapshot !== snapshot) {
      throw new ProjectServiceError("git-stale", "文件、索引或分支已变化，请刷新后重新检查。")
    }
    const fresh = lastInspectionCache.get(repository.root.path)!
    expectedHead = fresh.head
    expectedBranchRef = fresh.branchRef
    expectedIndexDigest = fresh.indexDigest
    checkedPaths = fresh.checkedPaths
  }

  const file = state.status.files.find(item => item.path === path)
  if (!file) throw new ProjectServiceError("not-found", "该文件不在当前变更列表中。")
  const targetPaths = file.oldPath === undefined ? [file.path] : [file.oldPath, file.path]

  // Diff 前校验目标文件与缓存状态一致，防并发编辑导致的陈旧差异。
  for (const targetPath of targetPaths) {
    const prevVer = checkedPaths.get(targetPath)
    if (prevVer !== undefined && prevVer !== "submodule") {
      const curVer = inputVersion(await workingInput(repository, targetPath))
      if (curVer !== prevVer) {
        lastInspectionCache.delete(repository.root.path)
        throw new ProjectServiceError("git-stale", "文件、索引或分支已变化，请刷新后重新检查。")
      }
    }
  }

  const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"]
  let text: string
  if (file.status === "??" || !state.status.head) {
    const result = await gitCommand(repository.root.path, [
      ...args, "--no-index", "--", process.platform === "win32" ? "NUL" : "/dev/null", file.path,
    ])
    if (result.state !== "exited" || result.code > 1) throw new ProjectServiceError("git-failed", "无法读取该文件的 Diff。")
    text = result.stdout.toString("utf8")
  } else {
    text = (await gitRun(repository.root.path, [...args, state.status.head, "--", ...targetPaths])).toString("utf8")
  }

  // Diff 后仅轻量校验 HEAD、索引及目标文件路径状态，避免再跑全仓 inspect()。
  await repository.root.verify()
  const [afterHead, afterIndex] = await Promise.all([readHead(repository), indexDigest(repository.indexPath)])
  if (afterHead.head !== expectedHead || afterHead.branchRef !== expectedBranchRef || afterIndex !== expectedIndexDigest) {
    lastInspectionCache.delete(repository.root.path)
    throw new ProjectServiceError("git-stale", "工作区变更已更新，请先刷新变更列表。")
  }
  for (const targetPath of targetPaths) {
    const prevVer = checkedPaths.get(targetPath)
    if (prevVer !== undefined && prevVer !== "submodule") {
      const afterVer = inputVersion(await workingInput(repository, targetPath))
      if (afterVer !== prevVer) {
        lastInspectionCache.delete(repository.root.path)
        throw new ProjectServiceError("git-stale", "工作区变更已更新，请先刷新变更列表。")
      }
    }
  }
  return {
    path,
    snapshot,
    truncated: text.length > DIFF_LIMIT,
    text: text.slice(0, DIFF_LIMIT).replace(/[\uD800-\uDBFF]$/u, "") || "无可显示的文本差异，可能仅权限、二进制或元数据有变化。",
  }
}
