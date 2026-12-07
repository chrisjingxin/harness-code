/**
 * 资产中心的单一目录读取状态，仅消费已有受限宿主端口。
 * 查询/刷新 → 立即加载并清游标 → 身份与审核资格核对 → 仅最新回包登记。
 * 页面按查询键投影，切视图后的首帧也不会借用上一视图的行或空态；不增加轮询或延时重试。
 */
import type * as A from "@workbench/collaboration-client/types"
import type { LocalAssetStatus, TeamAssetsHost } from "../../../shared/team-assets-host.js"

export type AssetDirectoryQuery = {
  accountId: string
  workspaceId: string
  view: "published" | "mine" | "review"
  q: string
  kind: "" | "skill" | "mcp"
  repository: string
  revision: number
}
type Snapshot = {
  key: string
  loading: boolean
  error: string
  notice: string
  admin: boolean | null
  redirect: "mine" | null
  assets: A.TeamAsset[]
  proposals: A.TeamAssetProposalSummary[]
  /** null为尚未确认；只有服务成功返回的空数组才表示没有本机选择。 */
  locals: LocalAssetStatus[] | null
  after: string | null
}
export const assetDirectoryKey = (query: AssetDirectoryQuery) => JSON.stringify(query)
export const emptyAssetDirectory = (): Snapshot => ({
  key: "",
  loading: true,
  error: "",
  notice: "",
  admin: null,
  redirect: null,
  assets: [],
  proposals: [],
  locals: null,
  after: null,
})
const value = async <T>(promise: Promise<A.CollaborationResult<T>>) => {
  const result = await promise
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

/** 每个已挂载资产页持有一个实例；取消只使旧读取失效，不伪装成后端请求已取消。 */
export class AssetDirectory {
  #snapshot = emptyAssetDirectory()
  #sequence = 0
  #listeners = new Set<() => void>()
  constructor(
    private readonly host: TeamAssetsHost,
    private readonly collaboration: Pick<A.CollaborationHost, "getWorkspaceAccess">,
  ) {}
  getSnapshot = () => this.#snapshot
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }
  #update(patch: Partial<Snapshot>) {
    this.#snapshot = { ...this.#snapshot, ...patch }
    for (const listener of this.#listeners) listener()
  }
  cancel() {
    this.#sequence++
  }
  /** 写入已确认时立刻失效旧读取；React随后以更新后的目标视图读取首屏。 */
  invalidate() {
    this.cancel()
    this.#update({ loading: true, error: "", notice: "", assets: [], proposals: [], after: null })
  }
  setLocal(local: LocalAssetStatus) {
    this.#update({
      locals: [...(this.#snapshot.locals ?? []).filter((s) => s.assetId !== local.assetId), local],
    })
  }
  /** 首屏替换，分页只追加同一查询的cursor；每个await之后再次核对请求序号。 */
  async load(query: AssetDirectoryQuery, more = false): Promise<void> {
    const key = assetDirectoryKey(query),
      previous = this.#snapshot
    if (more && (previous.key !== key || previous.loading || !previous.after)) return
    const after = more ? previous.after : null,
      sequence = ++this.#sequence
    const current = () => sequence === this.#sequence
    this.#update({
      ...(more ? {} : emptyAssetDirectory()),
      key,
      loading: true,
      error: "",
      notice: "",
    })
    try {
      const access = await value(this.collaboration.getWorkspaceAccess(query.workspaceId))
      if (!current()) return
      this.#update({ admin: access.role === "admin" })
      if (query.view === "review" && access.role !== "admin") {
        this.#update({ ...emptyAssetDirectory(), key, admin: false, redirect: "mine" })
        return
      }
      if (query.view === "published") {
        const result = await value(
          this.host.list(query.workspaceId, {
            q: query.q,
            ...(query.kind ? { kind: query.kind } : {}),
            ...(query.repository
              ? { scopeMode: "applicable" as const, repositoryIds: [query.repository] }
              : {}),
            ...(after ? { afterId: after } : {}),
          }),
        )
        if (!current()) return
        this.#update({
          assets: more ? [...previous.assets, ...result.items] : result.items,
          after: result.nextAfterId,
          loading: false,
        })
      } else {
        const result = await value(this.host.proposals(query.workspaceId, query.view, null, after))
        if (!current()) return
        this.#update({
          proposals: more ? [...previous.proposals, ...result.items] : result.items,
          after: result.nextAfterId,
          loading: false,
        })
      }
      const local = await this.host.localStatus(query.workspaceId)
      if (!current()) return
      this.#update(local.ok ? { locals: local.value } : { notice: local.error.message })
    } catch (error) {
      if (current())
        this.#update({
          error: error instanceof Error ? error.message : "无法读取资产目录。",
          loading: false,
        })
    }
  }
}
