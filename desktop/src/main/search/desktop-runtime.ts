/**
 * 原桌面存储/身份与独立搜索模块的装配。一个 origin/账号代次仅持有一个 worker。
 * 本人落盘冷建 → 元数据恢复缓存键/明确 MD → 查询时当前授权 → 关闭/换账号释放旧结果。
 * 不下载 history、不启动 Agent、不创建第二个身份或 HTTP 客户端。
 */
import { createHash } from "node:crypto"
import { lstat, mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { identityError, type CollaborationClient, type CollaborationState } from "@workbench/collaboration-client"
import type { ConversationSummary, CollaborationResult } from "@workbench/collaboration-client/types"
import type { ConversationPersonal, PersonalKey } from "../../shared/personal.js"
import type { DesktopSearchHit, DesktopSearchRequest, DesktopSearchResponse, LocalSearchIndexStatus, SearchHost } from "../../shared/search-host.js"
import type { LocalConversationStore } from "../local-conversation-store.js"
import { LocalReferenceStore } from "../local-reference-store.js"
import type { PersonalStore } from "../personal-store.js"
import type { ProjectMemoryStore } from "../workbench-context/memory-store.js"
import type { IndexHit, IndexReplacement } from "./index-model.js"
import { SearchIndexClient } from "./index-client.js"
import { SearchSourceCoordinator } from "./source-coordinator.js"
import { DesktopSearchService } from "./service.js"
import { projectCachedConversation, projectLocalConversation, projectMemory } from "./sources.js"

type Identity = NonNullable<ReturnType<CollaborationState["personalIdentity"]>>
type CacheKey = Extract<PersonalKey, { kind: "conversation" }>
type Description = { kind: "cached"; key: CacheKey; title: string } | { kind: "memory"; workspaceId: string; document: "team" | "personal" }
type Session = { identity: Identity; service: DesktopSearchService; local: SearchSourceCoordinator; descriptions: Map<string, Description>; directory: string }
export class DesktopSearchRuntime implements SearchHost {
  private session: Session | null = null
  private initializing: Promise<Session | null> | null = null
  private disposed = false
  private readonly listeners = new Set<(status: LocalSearchIndexStatus) => void>()
  private readonly cleanup: (() => void)[] = []
  constructor(private readonly options: {
    readonly identity: CollaborationState; readonly client: CollaborationClient | null; readonly origin: string; readonly userData: string
    readonly localConversations: LocalConversationStore; readonly personal: PersonalStore; readonly memory: ProjectMemoryStore; readonly workerUrl: URL
  }) {
    this.cleanup.push(options.identity.onStateChanged(() => {
      const current = options.identity.personalIdentity(), active = this.session
      if (active && (!current || current.accountId !== active.identity.accountId || current.generation !== active.identity.generation)) this.drop()
    }))
    this.cleanup.push(options.localConversations.subscribeChanges(event => {
      const active = this.session
      if (active?.identity.accountId === event.accountId) void active.local.changed(`local:${event.conversationId}`).catch(() => {})
    }))
    this.cleanup.push(options.personal.onConversationCacheChanged(event => {
      const active = this.session, key = event.key
      if (!active || !key.workspaceId || !key.projectId || !this.current(active.identity)) return
      const sourceId = `cached:${key.workspaceId}:${key.projectId}:${key.conversationId}`
      const existing = active.descriptions.get(sourceId)
      active.descriptions.set(sourceId, { kind: "cached", key, title: existing?.kind === "cached" ? existing.title : "共享会话" })
      void active.local.changed(sourceId).catch(() => {})
    }))
  }
  private current(identity: Identity): boolean {
    const now = this.options.identity.personalIdentity()
    return !this.disposed && !!now && identity.accountId === now.accountId && identity.generation === now.generation
  }
  private drop(): void {
    const old = this.session; this.session = null; this.initializing = null
    if (old) { this.options.localConversations.useReferenceStore(old.identity.accountId, null); void old.service.close().catch(() => {}) }
  }
  private async directory(identity: Identity): Promise<string> {
    if (!/^[a-f0-9]{32}$/.test(identity.accountId)) throw new Error("账号范围无效。")
    const parts = [this.options.userData, "workbench", "search", createHash("sha256").update(this.options.origin).digest("hex"), identity.accountId]
    let directory = parts[0]!
    for (let index = 0; index < parts.length; index++) {
      if (index) directory = join(directory, parts[index]!)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const info = await lstat(directory)
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("本机索引目录不可安全读取。")
    }
    const path = join(directory, "search.sqlite")
    try { const info = await lstat(path); if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error("本机索引文件不可安全读取。") }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
    return directory
  }
  private async cached(key: CacheKey): Promise<ConversationPersonal["syncCache"]> {
    const result = await this.options.personal.load(key)
    return result.ok ? (result.value.data as ConversationPersonal | null)?.syncCache ?? null : null
  }
  private async initialize(identity: Identity): Promise<Session | null> {
    const directory = await this.directory(identity)
    if (!this.current(identity)) return null
    const descriptions = new Map<string, Description>(), workspaceNames = new Map<string, string>(), projectNames = new Map<string, string>()
    const snapshot = await this.options.identity.getState()
    if (snapshot.ok && snapshot.value.status === "signedIn") snapshot.value.workspaces.forEach(workspace => workspaceNames.set(workspace.id, workspace.name))
    if (!this.current(identity)) return null
    const read = async (sourceId: string): Promise<IndexReplacement | null> => {
      if (!this.current(identity)) return null
      if (sourceId.startsWith("local:")) {
        const detail = await this.options.localConversations.get(identity.accountId, sourceId.slice(6))
        if (!detail.ok) { if (detail.error.code === "RESOURCE_NOT_FOUND") return null; throw new Error(detail.error.message) }
        return projectLocalConversation(detail.value)
      }
      const description = descriptions.get(sourceId)
      if (!description) return null
      if (description.kind === "cached") {
        const cache = await this.cached(description.key)
        if (!cache || !description.key.workspaceId || !description.key.projectId) return null
        return projectCachedConversation({ ...description.key, workspaceId: description.key.workspaceId, projectId: description.key.projectId, title: description.title }, cache)
      }
      const memory = await this.options.memory.readForSearch({ origin: this.options.origin, accountId: identity.accountId, workspaceId: description.workspaceId }, description.document, () => this.current(identity))
      if (memory.status !== "ready") return null
      return projectMemory({ ...description, updatedAtMs: memory.updatedAtMs ?? 0 }, memory.content)
    }
    const index = new SearchIndexClient(join(directory, "search.sqlite"), this.options.workerUrl)
    const local = new SearchSourceCoordinator(index, { read, current: async (hit: IndexHit) => {
      const latest = await read(hit.sourceId)
      return this.current(identity) && !!latest && latest.revision === hit.revision && latest.documents.some(doc => doc.key === hit.key)
    } })
    const sourceIds = async () => {
      const own = await this.options.localConversations.list(identity.accountId)
      if (!own.ok) throw new Error(own.error.message)
      const ids = own.value.map(item => `local:${item.conversationId}`)
      const account = this.options.identity.personalIdentity()
      if (account?.offline || !this.options.client || !this.current(identity)) return ids
      for (const workspaceId of account!.workspaces) {
        for (const document of ["team", "personal"] as const) {
          const sourceId = `memory:${workspaceId}:${document}`
          descriptions.set(sourceId, { kind: "memory", workspaceId, document }); ids.push(sourceId)
        }
        const projects = await this.options.client.listProjects(workspaceId)
        if (!projects.ok || !this.current(identity)) continue
        for (const project of projects.value.projects) {
          projectNames.set(project.projectId, project.name)
          const list = await this.options.client.listProjectConversations(workspaceId, project.projectId)
          if (!list.ok || !this.current(identity)) continue
          for (const conversation of list.value.conversations.filter((value: ConversationSummary) => value.shareMode === "full")) {
            const key: CacheKey = { kind: "conversation", workspaceId, projectId: project.projectId, conversationId: conversation.conversationId }
            const sourceId = `cached:${workspaceId}:${project.projectId}:${conversation.conversationId}`
            descriptions.set(sourceId, { kind: "cached", key, title: conversation.title }); ids.push(sourceId)
          }
        }
      }
      return ids
    }
    const service = new DesktopSearchService(index, local, {
      current: () => this.current(identity), sourceIds,
      search: (input, signal) => this.options.client && !this.options.identity.personalIdentity()?.offline
        ? this.options.client.search(input, signal) : Promise.resolve(identityError("NETWORK_UNAVAILABLE", "当前离线，仅可搜索本人本机历史。")),
      names: (workspaceId, projectId) => ({ workspaceName: workspaceId ? workspaceNames.get(workspaceId) ?? null : null, projectName: projectId ? projectNames.get(projectId) ?? null : null }),
      hasCached: async (hit: DesktopSearchHit) => {
        if (hit.locator.kind !== "shared_message" || hit.locator.sequence === null || !hit.workspaceId || !hit.projectId) return false
        const cache = await this.cached({ kind: "conversation", workspaceId: hit.workspaceId, projectId: hit.projectId, conversationId: hit.locator.conversationId })
        return !!cache?.messages.some(message => message.sequence === (hit.locator.kind === "shared_message" ? hit.locator.sequence : null))
      },
    })
    const active = { identity, directory, descriptions, service, local }
    this.session = active
    service.onChanged(status => this.listeners.forEach(listener => { try { listener(status) } catch { /* 状态展示不影响索引。 */ } }))
    const references = new LocalReferenceStore(this.options.localConversations.referenceDirectory(identity.accountId), {
      current: () => this.current(identity),
      resolve: async locator => {
        const source = await read(locator.kind === "local_message" ? `local:${locator.conversationId}` : `memory:${locator.workspaceId}:${locator.document}`)
        const document = source?.documents.find(item => {
          const target = item.locator
          return target.kind === locator.kind && (target.kind === "local_memory" && locator.kind === "local_memory" ? target.paragraph === locator.paragraph
            : target.kind === "local_message" && locator.kind === "local_message" && target.turnId === locator.turnId && target.field === locator.field && target.itemIndex === locator.itemIndex)
        })
        return document ? { title: document.title, text: document.text, revision: document.revision } : null
      },
      available: async locator => {
        if (!this.current(identity)) return false
        if (locator.kind === "local_message") return !!await this.options.localConversations.getRecord(identity.accountId, locator.conversationId)
        if (!this.options.client || this.options.identity.personalIdentity()?.offline) return false
        const workspaces = await this.options.client.listWorkspaces()
        return workspaces.ok && this.current(identity) && workspaces.value.workspaces.some(item => item.id === locator.workspaceId)
      },
    })
    this.options.localConversations.useReferenceStore(identity.accountId, references)
    await service.rebuildLocalIndex()
    if (!this.current(identity)) { await service.close(); return null }
    return active
  }
  private async ensure(): Promise<Session | null> {
    const identity = this.options.identity.personalIdentity()
    if (!identity || this.disposed) return null
    if (this.session && this.current(this.session.identity)) return this.session
    if (!this.initializing) this.initializing = this.initialize(identity).finally(() => { this.initializing = null })
    return this.initializing
  }
  async prepareReferences(): Promise<void> { await this.ensure() }
  async query(input: DesktopSearchRequest): Promise<CollaborationResult<DesktopSearchResponse>> {
    try {
      const active = await this.ensure()
      if (!active) return identityError("AUTHENTICATION_REQUIRED", "请先登录。")
      // 打开面板后的明确关键词查询顺带检查已知两份 MD 的外部变化，不初始化/迁移文件。
      for (const [id, description] of active.descriptions) if (description.kind === "memory") await active.local.changed(id).catch(() => {})
      return active.service.query(input)
    } catch { return identityError("SERVICE_UNAVAILABLE", "本机搜索暂不可用，可尝试重建索引。") }
  }
  async rebuildLocalIndex(): Promise<CollaborationResult<null>> {
    const old = this.session
    if (old) {
      this.session = null; this.options.localConversations.useReferenceStore(old.identity.accountId, null); await old.service.close()
      for (const suffix of ["", "-journal", "-wal", "-shm"]) await rm(join(old.directory, "search.sqlite" + suffix), { force: true })
    }
    try { return await this.ensure() ? { ok: true, value: null } : identityError("AUTHENTICATION_REQUIRED", "请先登录。") }
    catch { return identityError("SERVICE_UNAVAILABLE", "无法重建本机索引，请稍后重试。") }
  }
  onChanged(listener: (status: LocalSearchIndexStatus) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  async dispose(): Promise<void> { this.disposed = true; this.cleanup.forEach(unsubscribe => unsubscribe()); const old = this.session; this.drop(); if (old) await old.service.close(); this.listeners.clear() }
}
