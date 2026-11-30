/**
 * 原生文件选择 → 固定账号/服务隔离副本 → 用户确认上传 → 原身份客户端真实ready回执。
 * 页面不能提交本机路径或任意URL；主进程重查项目权限，并在切号/登出/窗口释放时取消旧传输。
 * 预览只返回有界纯文本/图片字节，其他内容只能由用户主动另存为，不调用系统执行文件。
 */
import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { basename, extname, join } from "node:path"
import { identityError, type CollaborationState } from "@workbench/collaboration-client"
import type { AttachmentContentType, AttachmentDetail, AttachmentListQuery, CollaborationResult } from "@workbench/collaboration-client/types"
import type { AttachmentChoice, AttachmentPreview, AttachmentTransferNotice } from "../../shared/attachments-host.js"

const LIMIT = 20 * 1024 * 1024
const LIFETIME = 24 * 60 * 60 * 1000
const TYPES: Record<string, AttachmentContentType> = {
  ".txt": "text/plain", ".log": "text/plain", ".md": "text/markdown", ".csv": "text/csv",
  ".json": "application/json", ".yaml": "application/yaml", ".yml": "application/yaml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".pdf": "application/pdf", ".zip": "application/zip", ".gz": "application/gzip",
}
type Identity = NonNullable<ReturnType<CollaborationState["personalIdentity"]>>
type Selection = {
  choice: AttachmentChoice; identity: Identity; workspace: string; project: string; source: string | null
  sha256: string; path: string; created: number; requestId: string; attachmentId: string | null
}
type Transfer = { selection: Selection; controller: AbortController }
export interface AttachmentsServiceOptions {
  identity: CollaborationState
  /** 调用方按服务origin散列隔离该目录，不使用用户项目目录或PersonalStore。 */
  root: string
  chooseFiles(): Promise<readonly string[]>
  chooseSave(name: string): Promise<string | null>
  notify(notice: AttachmentTransferNotice): void
}

/** 一个可信窗口拥有一个服务；失败重试使用同一副本、requestId和服务端attachmentId。 */
export class AttachmentsService {
  readonly #selections = new Map<string, Selection>()
  readonly #transfers = new Map<string, Transfer>()
  readonly #operations = new Map<string, Selection>()
  readonly #unsubscribe: () => void
  readonly #ready: Promise<void>
  readonly #expiryTimer: ReturnType<typeof setInterval>
  #disposed = false

  constructor(private readonly options: AttachmentsServiceOptions) {
    this.#ready = this.#sweep()
    void this.#ready.catch(() => {}) // 保留失败供选择请求返回受控错误，避免初始化异步拒绝无人处理。
    this.#unsubscribe = options.identity.onStateChanged(() => {
      for (const selection of this.#selections.values()) if (!this.#live(selection.identity, selection.workspace)) void this.#release(selection)
      for (const transfer of this.#transfers.values()) if (!this.#live(transfer.selection.identity, transfer.selection.workspace)) transfer.controller.abort()
    })
    this.#expiryTimer = setInterval(() => {
      for (const selection of this.#selections.values()) {
        if (Date.now() - selection.created < LIFETIME) continue
        for (const transfer of this.#transfers.values()) if (transfer.selection === selection) transfer.controller.abort()
        void this.#release(selection)
      }
      void this.#sweep().catch(() => {})
    }, 60_000)
    this.#expiryTimer.unref()
  }

  async chooseFiles(workspace: string, project: string, source: string | null): Promise<CollaborationResult<AttachmentChoice[]>> {
    const token = this.#identity(workspace)
    if (!token) return this.#signedOut()
    const allowed = await this.options.identity.withWorkspace(workspace, async client => {
      const detail = await client.getProject(workspace, project)
      if (!detail.ok) return detail
      if (detail.value.project.status !== "active") return identityError("PROJECT_ARCHIVED", "项目已归档。")
      if (source) {
        const conversation = await client.getProjectConversation(workspace, project, source)
        if (!conversation.ok) return conversation
        if (conversation.value.conversation.ownerUserId !== token.accountId) return identityError("CONVERSATION_FORBIDDEN", "仅本人共享会话可上传附件。")
      }
      return { ok: true as const, value: null }
    }, { publishConnectionError: false })
    if (!allowed.ok) return allowed
    const created: Selection[] = []
    try {
      await this.#ready
      const paths = await this.options.chooseFiles()
      if (!this.#live(token, workspace)) return this.#signedOut()
      if (paths.length > 10) return identityError("INVALID_REQUEST", "每次最多选择10个共享附件。")
      for (const path of paths) {
        const name = basename(path)
        const contentType = TYPES[extname(name).toLowerCase()]
        if (!contentType || name === "." || name === ".." || [...name].length > 180 || /[\u0000-\u001f\u007f\\/]/.test(name)) throw new Error("文件类型或文件名不支持共享。")
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
        let bytes: Buffer
        try {
          const info = await file.stat()
          if (!info.isFile() || info.size < 1 || info.size > LIMIT) throw new Error("每个文件须为1字节至20 MiB。")
          bytes = Buffer.alloc(info.size + 1)
          let length = 0
          while (length < bytes.length) {
            const read = await file.read(bytes, length, bytes.length - length, null)
            if (!read.bytesRead) break
            length += read.bytesRead
          }
          if (length !== info.size) throw new Error("选择期间文件已变化，请重新选择。")
          bytes = bytes.subarray(0, length)
        } finally { await file.close() }
        if (!this.#live(token, workspace)) throw new Error("账号已变化，请重新选择文件。")
        const id = randomUUID()
        const dir = join(this.options.root, token.accountId)
        await mkdir(dir, { recursive: true, mode: 0o700 })
        const fixed = join(dir, id + ".copy")
        await writeFile(fixed, bytes, { flag: "wx", mode: 0o600, flush: true })
        const selection: Selection = { choice: { selectionId: id, name, contentType, sizeBytes: bytes.length }, identity: token,
          workspace, project, source, sha256: createHash("sha256").update(bytes).digest("hex"), path: fixed,
          created: Date.now(), requestId: randomUUID(), attachmentId: null }
        created.push(selection)
        this.#selections.set(id, selection)
      }
      if (!this.#live(token, workspace)) throw new Error("账号已变化，请重新选择文件。")
      return { ok: true, value: created.map(s => s.choice) }
    } catch (error) {
      await Promise.all(created.map(s => this.#release(s)))
      const message = error instanceof Error && !('code' in error) ? error.message : "无法读取所选文件，请重新选择。"
      return identityError("INVALID_REQUEST", message)
    }
  }

  async upload(workspace: string, project: string, selectionId: string, operationId: string): Promise<CollaborationResult<AttachmentDetail>> {
    const selection = this.#selections.get(selectionId)
    if (!selection || selection.workspace !== workspace || selection.project !== project || !this.#live(selection.identity, workspace)) return this.#signedOut()
    if (Date.now() - selection.created >= LIFETIME) { await this.#release(selection); return identityError("ATTACHMENT_UPLOAD_EXPIRED", "本次选择已过期，请重新选择。") }
    if (this.#transfers.has(operationId) || [...this.#transfers.values()].some(t => t.selection === selection)) return identityError("INVALID_REQUEST", "该文件正在上传。")
    const controller = new AbortController()
    this.#transfers.set(operationId, { selection, controller })
    this.#operations.set(operationId, selection)
    const notice = (phase: AttachmentTransferNotice["phase"], transferredBytes: number, message: string) => {
      if (this.#live(selection.identity, workspace)) this.options.notify({ operationId, phase, transferredBytes, totalBytes: selection.choice.sizeBytes, message })
    }
    try {
      const bytes = await readFile(selection.path)
      if (bytes.length !== selection.choice.sizeBytes || createHash("sha256").update(bytes).digest("hex") !== selection.sha256) throw new Error("本次选择副本已变化，请重新选择。")
      const result = await this.options.identity.withWorkspace(workspace, async client => {
        controller.signal.throwIfAborted()
        if (!selection.attachmentId) {
          const reservation = await client.createAttachment(workspace, project, {
            requestId: selection.requestId, name: selection.choice.name, contentType: selection.choice.contentType,
            sizeBytes: bytes.length, sha256: selection.sha256, sourceConversationId: selection.source,
          }, controller.signal)
          if (!reservation.ok) return reservation
          if (reservation.value.projectId !== project || reservation.value.sha256 !== selection.sha256 || reservation.value.sizeBytes !== bytes.length) return identityError("INVALID_SERVER_RESPONSE", "附件预约与所选文件不符。")
          selection.attachmentId = reservation.value.attachmentId
        }
        notice("uploading", 0, "正在上传固定副本…")
        const uploaded = await client.uploadAttachmentContent(workspace, project, selection.attachmentId, bytes, {
          signal: controller.signal,
          onProgress: transferred => notice(transferred === bytes.length ? "confirming" : "uploading", transferred,
            transferred === bytes.length ? "正在核对服务端确认…" : "正在上传固定副本…"),
        })
        if (uploaded.ok && (uploaded.value.state !== "ready" || uploaded.value.attachmentId !== selection.attachmentId
          || uploaded.value.projectId !== project || uploaded.value.sha256 !== selection.sha256 || uploaded.value.sizeBytes !== bytes.length)) return identityError("INVALID_SERVER_RESPONSE", "服务尚未确认完整附件。")
        return uploaded
      }, { publishConnectionError: false })
      if (controller.signal.aborted) { notice("cancelled", 0, "上传已取消；预约会自动到期。"); await this.#release(selection); return identityError("NETWORK_UNAVAILABLE", "上传已取消，任务尚未提交。") }
      if (!this.#live(selection.identity, workspace)) return this.#signedOut()
      if (result.ok) { notice("ready", bytes.length, "附件已共享给当前项目成员。"); await this.#release(selection) }
      else notice("failed", 0, result.error.message)
      return result
    } catch {
      if (controller.signal.aborted) { await this.#release(selection); notice("cancelled", 0, "上传已取消。") }
      else notice("failed", 0, "无法完成上传，可重试同一文件。")
      return identityError("NETWORK_UNAVAILABLE", controller.signal.aborted ? "上传已取消。" : "无法完成上传，可重试同一文件。")
    } finally { this.#transfers.delete(operationId) }
  }

  async cancel(operationId: string): Promise<void> {
    const transfer = this.#transfers.get(operationId)
    transfer?.controller.abort()
    const selection = transfer?.selection ?? this.#operations.get(operationId) ?? this.#selections.get(operationId)
    if (selection) await this.#release(selection)
  }

  list(workspace: string, project: string, query: AttachmentListQuery) {
    return this.options.identity.withWorkspace(workspace, async c => {
      const result = await c.listAttachments(workspace, project, query)
      if (result.ok && result.value.items.some(a => a.projectId !== project)) return identityError("INVALID_SERVER_RESPONSE", "附件列表与当前项目不符。")
      return result
    }, { publishConnectionError: false })
  }
  read(workspace: string, project: string, id: string) {
    return this.options.identity.withWorkspace(workspace, async c => {
      const result = await c.readAttachment(workspace, project, id)
      if (result.ok && (result.value.projectId !== project || result.value.attachmentId !== id)) return identityError("INVALID_SERVER_RESPONSE", "附件与当前项目不符。")
      return result
    }, { publishConnectionError: false })
  }
  remove(workspace: string, project: string, id: string) {
    return this.options.identity.withWorkspace(workspace, c => c.deleteAttachment(workspace, project, id), { publishConnectionError: false })
  }

  async preview(workspace: string, project: string, id: string): Promise<CollaborationResult<AttachmentPreview>> {
    return this.options.identity.withWorkspace<AttachmentPreview>(workspace, async client => {
      const detail = await client.readAttachment(workspace, project, id)
      if (!detail.ok) return detail
      if (detail.value.projectId !== project || detail.value.attachmentId !== id) return identityError("INVALID_SERVER_RESPONSE", "附件与当前项目不符。")
      if (detail.value.state !== "ready") return identityError("ATTACHMENT_NOT_READY", "附件尚未确认。")
      const type = detail.value.contentType
      const text = type.startsWith("text/") || ["application/json", "application/yaml"].includes(type)
      const image = type.startsWith("image/") && detail.value.sizeBytes <= 4 * 1024 * 1024
      if (!text && !image) return { ok: true, value: { kind: "download_only" } }
      const downloaded = await client.readAttachmentContent(workspace, project, id, detail.value)
      if (!downloaded.ok) return downloaded
      if (image) return { ok: true, value: { kind: "image", bytes: downloaded.value, contentType: type } }
      const truncated = downloaded.value.length > 256 * 1024
      return { ok: true, value: { kind: "text", text: new TextDecoder("utf-8").decode(downloaded.value.subarray(0, 256 * 1024), { stream: truncated }), truncated } }
    }, { publishConnectionError: false })
  }

  async save(workspace: string, project: string, id: string): Promise<CollaborationResult<{ saved: boolean }>> {
    const token = this.#identity(workspace)
    if (!token) return this.#signedOut()
    const detail = await this.read(workspace, project, id)
    if (!detail.ok) return detail
    if (detail.value.state !== "ready") return identityError("ATTACHMENT_NOT_READY", "附件尚未确认。")
    const path = await this.options.chooseSave(detail.value.name)
    if (!path) return { ok: true, value: { saved: false } }
    if (!this.#live(token, workspace)) return this.#signedOut()
    const downloaded = await this.options.identity.withWorkspace(workspace,
      c => c.readAttachmentContent(workspace, project, id, { sizeBytes: detail.value.sizeBytes, sha256: detail.value.sha256 }), { publishConnectionError: false })
    if (!downloaded.ok) return downloaded
    const temp = path + "." + randomUUID() + ".part"
    try {
      await writeFile(temp, downloaded.value, { flag: "wx", mode: 0o600, flush: true })
      if (!this.#live(token, workspace)) return this.#signedOut()
      await rename(temp, path)
      return { ok: true, value: { saved: true } }
    } catch { return identityError("INVALID_REQUEST", "无法保存到所选位置，请重新选择。") }
    finally { await rm(temp, { force: true }).catch(() => {}) }
  }

  async dispose(): Promise<void> {
    this.#disposed = true; this.#unsubscribe()
    clearInterval(this.#expiryTimer)
    for (const t of this.#transfers.values()) t.controller.abort()
    await Promise.all([...this.#selections.values()].map(s => this.#release(s)))
  }
  #identity(workspace: string): Identity | null {
    const token = this.options.identity.personalIdentity()
    return token && !token.offline && token.workspaces.includes(workspace) && !this.#disposed ? token : null
  }
  #live(token: Identity, workspace: string): boolean {
    const current = this.#identity(workspace)
    return current?.accountId === token.accountId && current?.generation === token.generation
  }
  #signedOut() { return identityError("AUTHENTICATION_REQUIRED", "请使用当前登录账号重新选择或读取附件。") }
  async #release(s: Selection): Promise<void> {
    this.#selections.delete(s.choice.selectionId)
    for (const [operation, selection] of this.#operations) if (selection === s) this.#operations.delete(operation)
    await rm(s.path, { force: true }).catch(() => {})
  }
  async #sweep(): Promise<void> {
    await mkdir(this.options.root, { recursive: true, mode: 0o700 })
    for (const account of await readdir(this.options.root)) {
      if (!/^[0-9a-f]{32}$/.test(account)) continue
      const dir = join(this.options.root, account)
      for (const file of await readdir(dir).catch(() => [] as string[])) {
        if (!/^[0-9a-f-]{36}\.copy$/.test(file)) continue
        const path = join(dir, file)
        const info = await stat(path).catch(() => null)
        if (info && Date.now() - info.mtimeMs >= LIFETIME) await rm(path, { force: true }).catch(() => {})
      }
    }
  }
}
