/**
 * 桌面搜索融合：本人事实候选 → 当次云端权限 → 释放缓存/MD → 有限分组。
 * 上游由现有主进程注入身份、client.search 和事实 reader；此模块不建立身份或 HTTP 客户端。
 */
import { createHash } from "node:crypto"
import { identityError } from "@workbench/collaboration-client"
import type { CachedSearchSource, CloudSearchKind, CollaborationResult, GlobalSearchRequest, GlobalSearchResponse } from "@workbench/collaboration-client/types"
import type { DesktopSearchGroup, DesktopSearchHit, DesktopSearchKind, DesktopSearchRequest, DesktopSearchResponse, LocalSearchIndexStatus } from "../../shared/search-host.js"
import type { IndexHit, IndexPage } from "./index-model.js"
import type { SearchIndexClient } from "./index-client.js"
import type { SearchSourceCoordinator } from "./source-coordinator.js"
import { normalizeSearchText, searchTerms } from "./text.js"

const KINDS: readonly DesktopSearchKind[] = ["local_message", "shared_message", "local_memory", "knowledge", "task"]
const CLOUD: readonly CloudSearchKind[] = ["shared_message", "knowledge", "task"]
type CursorPart = { after?: string; skipped: string[]; done: boolean }
type SharedCursor = { signature: string; cloud: CursorPart; local: CursorPart }
const initialPart = (): CursorPart => ({ skipped: [], done: false })
const sourceKey = (value: CachedSearchSource) => JSON.stringify([value.workspaceId, value.projectId, value.conversationId])
const hitKey = (hit: DesktopSearchHit) => JSON.stringify([hit.kind, hit.workspaceId, hit.projectId, hit.locator])

export interface DesktopSearchSources {
  current(): boolean
  search(input: GlobalSearchRequest, signal: AbortSignal): Promise<CollaborationResult<GlobalSearchResponse>>
  sourceIds(): Promise<readonly string[]>
  names(workspaceId: string | null, projectId: string | null): { workspaceName: string | null; projectName: string | null }
  hasCached(hit: DesktopSearchHit): Promise<boolean>
}
/** 每实例只属于一个已确认账号；换身份由原主进程关闭实例。 */
export class DesktopSearchService {
  private serial = 0
  private request: AbortController | null = null
  private state: LocalSearchIndexStatus = { state: "updating", documents: 0, sources: 0, incomplete: false, message: "正在整理本机索引。" }
  private readonly listeners = new Set<(status: LocalSearchIndexStatus) => void>()
  constructor(private readonly index: SearchIndexClient, private readonly local: SearchSourceCoordinator, private readonly sources: DesktopSearchSources) {}
  onChanged(listener: (status: LocalSearchIndexStatus) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  private async status(state: LocalSearchIndexStatus["state"] = "ready", message = ""): Promise<LocalSearchIndexStatus> {
    this.state = { ...await this.index.status(), state, message }
    for (const listener of this.listeners) { try { listener(this.state) } catch { /* 展示失败不改变事实或 worker。 */ } }
    return this.state
  }
  async rebuildLocalIndex(): Promise<CollaborationResult<null>> {
    try {
      if (!this.sources.current()) return identityError("AUTHENTICATION_REQUIRED", "请先登录。")
      await this.status("updating", "正在整理本机索引。")
      await this.local.rebuild(await this.sources.sourceIds())
      if (!this.sources.current()) return identityError("NETWORK_UNAVAILABLE", "本机身份已变化。")
      await this.status(); return { ok: true, value: null }
    } catch { this.state = { ...this.state, state: "unavailable", message: "本机索引暂不可用，请重试重建。" }; return identityError("SERVICE_UNAVAILABLE", this.state.message) }
  }
  private localHit(hit: IndexHit): DesktopSearchHit {
    const locator = hit.locator.kind === "cached_message" ? { kind: "shared_message" as const, conversationId: hit.locator.conversationId, sequence: hit.locator.sequence } : hit.locator
    return { kind: hit.kind === "cached_message" ? "shared_message" : hit.kind, key: hit.key, workspaceId: hit.workspaceId,
      ...this.sources.names(hit.workspaceId, hit.projectId), projectId: hit.projectId, title: hit.title, updatedAtMs: hit.updatedAtMs,
      snippet: hit.snippet, matchRanges: hit.matchRanges, locator, bodyAvailability: hit.kind === "cached_message" ? "cached" : "local", historyTrimmed: hit.historyTrimmed }
  }
  /** 只接受非空明确关键词；新查询/账号变化使旧请求结果失效。 */
  async query(input: DesktopSearchRequest): Promise<CollaborationResult<DesktopSearchResponse>> {
    this.request?.abort(); const request = new AbortController(); this.request = request; const id = ++this.serial
    const current = () => id === this.serial && !request.signal.aborted && this.sources.current()
    try {
      const words = searchTerms(input.query)
      const kinds = input.types ?? KINDS
      if (!words.length || !kinds.length || kinds.some(kind => !KINDS.includes(kind)) || new Set(kinds).size !== kinds.length
        || input.projectId && !input.workspaceId || input.after && !kinds.includes(input.after.source)) return identityError("INVALID_REQUEST", "搜索条件无效。")
      if (!current()) return identityError("AUTHENTICATION_REQUIRED", "请先登录。")
      const signature = createHash("sha256").update(JSON.stringify([words, input.workspaceId, input.projectId, kinds])).digest("hex")
      let shared: SharedCursor = { signature, cloud: initialPart(), local: initialPart() }
      if (input.after?.source === "shared_message") shared = this.sharedCursor(input.after.cursor, signature)
      const activeKinds = input.after ? [input.after.source] : kinds
      // 先取本机候选，只发送至多 20 个来源三元组；未获本次授权前绝不释放其片段。
      const cached = activeKinds.includes("shared_message") && !shared.local.done
        ? await this.index.query({ query: input.query, kinds: ["cached_message"], workspaceId: input.workspaceId, projectId: input.projectId, after: shared.local.after, limit: 20 }) : null
      const candidates = [...new Map((cached?.items ?? []).flatMap(hit => hit.locator.kind === "cached_message" ? [[sourceKey(hit.locator), {
        workspaceId: hit.locator.workspaceId, projectId: hit.locator.projectId, conversationId: hit.locator.conversationId,
      }] as const] : [])).values()]
      const cloudKinds = activeKinds.filter((kind): kind is CloudSearchKind => CLOUD.includes(kind as CloudSearchKind))
      let remote: GlobalSearchResponse | null = null, remoteMessage = "当前无法确认团队读取权限。"
      if (cloudKinds.length || activeKinds.includes("local_memory")) {
        const result = await this.sources.search({ query: input.query, workspaceId: input.workspaceId, projectId: input.projectId,
          types: cloudKinds.length ? cloudKinds : ["task"], cachedSources: candidates,
          ...(input.after && CLOUD.includes(input.after.source as CloudSearchKind) && (input.after.source !== "shared_message" || shared.cloud.after)
            ? { after: { source: input.after.source as CloudSearchKind, cursor: input.after.source === "shared_message" ? shared.cloud.after! : input.after.cursor } } : {}),
        }, request.signal)
        if (result.ok) remote = result.value
        else remoteMessage = result.error.message
      }
      if (!current()) return identityError("NETWORK_UNAVAILABLE", "搜索已变化，请重新查询。")
      const allowedCaches = new Set(remote?.authorizedCachedSources.map(sourceKey) ?? [])
      const allowedWorkspaces = new Set(remote?.authorizedWorkspaceIds ?? [])
      const groups: DesktopSearchGroup[] = [], states: DesktopSearchResponse["sources"][number][] = []
      for (const kind of activeKinds) {
        if (kind === "local_message" || kind === "local_memory") {
          const page = await this.local.query({ query: input.query, kinds: [kind], workspaceId: input.workspaceId, projectId: input.projectId,
            after: input.after?.source === kind ? input.after.cursor : undefined }, hit => kind === "local_message" || !!hit.workspaceId && allowedWorkspaces.has(hit.workspaceId))
          groups.push({ source: kind, items: page.items.map(hit => this.localHit(hit)), nextAfter: page.nextAfter })
          states.push({ source: kind, state: kind === "local_memory" && !remote ? "unavailable" : "ready", message: kind === "local_memory" && !remote ? remoteMessage : "" })
        } else {
          const group = remote?.groups.find(item => item.source === kind)
          const items: DesktopSearchHit[] = []
          for (const hit of group?.items ?? []) {
            const value: DesktopSearchHit = { ...hit, bodyAvailability: hit.locator.kind === "shared_message" && hit.locator.sequence !== null ? "needs_sync" : "metadata_only", historyTrimmed: false }
            items.push(hit.kind === "knowledge" ? { ...value, bodyAvailability: "needs_sync" } : await this.sources.hasCached(value) ? { ...value, bodyAvailability: "cached" } : value)
          }
          if (kind === "shared_message") {
            // 缓存页也按事实版本再核对；跳过无权候选时保留续页，不能让前一批无权冒充全局到尾。
            const valid = cached ? await this.local.query({ query: input.query, kinds: ["cached_message"], workspaceId: input.workspaceId,
              projectId: input.projectId, after: shared.local.after }, hit => hit.locator.kind === "cached_message" && allowedCaches.has(sourceKey(hit.locator))) : null
            // 授权仅针对当前原始页；后续候选由用户下一次“更多”重新请求授权。
            const authorizedItems = (valid?.items ?? []).filter(hit => cached?.items.some(item => item.key === hit.key)).map(hit => this.localHit(hit))
            const merged = this.mergeShared(shared, shared.cloud.done ? [] : items, group?.nextAfter ?? null, authorizedItems,
              cached?.nextAfter ?? null, words)
            groups.push({ source: kind, ...merged })
          } else groups.push({ source: kind, items, nextAfter: group?.nextAfter ?? null })
          states.push(remote?.sources.find(item => item.source === kind) ?? { source: kind, state: "unavailable", message: remoteMessage })
        }
      }
      if (!current()) return identityError("NETWORK_UNAVAILABLE", "搜索已变化，请重新查询。")
      const indexStatus = await this.status(this.state.state, this.state.message)
      return current() ? { ok: true, value: { groups, sources: states, indexStatus } } : identityError("NETWORK_UNAVAILABLE", "搜索身份已变化。")
    } catch { return identityError("SERVICE_UNAVAILABLE", "搜索暂不可用，请重试或重建本机索引。") }
  }
  private sharedCursor(value: string, signature: string): SharedCursor {
    if (value.length > 16384) throw new Error("无效游标")
    const cursor: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"))
    if (!cursor || typeof cursor !== "object" || !("signature" in cursor) || cursor.signature !== signature) throw new Error("搜索游标已失效")
    const part = (value: unknown): value is CursorPart => !!value && typeof value === "object" && "skipped" in value && Array.isArray(value.skipped)
      && value.skipped.length <= 20 && value.skipped.every(key => typeof key === "string" && key.length <= 240)
      && "done" in value && typeof value.done === "boolean" && (!("after" in value) || typeof value.after === "string" && value.after.length <= 4096)
    if (!("cloud" in cursor) || !part(cursor.cloud) || !("local" in cursor) || !part(cursor.local)) throw new Error("搜索游标已失效")
    return { signature, cloud: cursor.cloud, local: cursor.local }
  }
  private mergeShared(cursor: SharedCursor, cloud: DesktopSearchHit[], cloudNext: string | null, local: DesktopSearchHit[], localNext: string | null, words: readonly string[]) {
    const tier = (hit: DesktopSearchHit) => normalizeSearchText(hit.title) === words.join(" ") ? 0 : words.every(word => normalizeSearchText(hit.title).includes(word)) ? 1 : 2
    const all = [...cloud.filter(hit => !cursor.cloud.skipped.includes(hit.key)), ...local.filter(hit => !cursor.local.skipped.includes(hit.key))]
      .sort((a, b) => tier(a) - tier(b) || b.updatedAtMs - a.updatedAtMs || a.key.localeCompare(b.key))
    const identities = new Set<string>(), selected: DesktopSearchHit[] = []
    for (const hit of all) { const key = hitKey(hit); if (identities.has(key)) continue; if (selected.length === 20) break; identities.add(key); selected.push(hit) }
    const advance = (old: CursorPart, page: DesktopSearchHit[], next: string | null): CursorPart => {
      if (old.done) return old
      const skipped = [...new Set([...old.skipped, ...page.filter(hit => identities.has(hitKey(hit))).map(hit => hit.key)])]
      return page.every(hit => skipped.includes(hit.key)) ? { after: next ?? undefined, skipped: [], done: !next } : { ...old, skipped }
    }
    const next = { signature: cursor.signature, cloud: advance(cursor.cloud, cloud, cloudNext), local: advance(cursor.local, local, localNext) }
    return { items: selected, nextAfter: next.cloud.done && next.local.done ? null : Buffer.from(JSON.stringify(next)).toString("base64url") }
  }
  async close(): Promise<void> { ++this.serial; this.request?.abort(); this.listeners.clear(); await this.local.close() }
}
