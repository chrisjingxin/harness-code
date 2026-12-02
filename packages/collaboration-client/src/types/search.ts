/**
 * HC-248 用户级搜索的唯一 TS 线上类型。与现有 collaboration schema 同名定义对齐；
 * 当前公共出口/路由由统筹串行接入，桌面不得绕过 exports 导入此文件。
 */
export type CloudSearchKind = "shared_message" | "knowledge" | "task"
/** Workspace/Project/会话共同确定缓存来源；请求只带标识，不带本机正文。 */
export interface CachedSearchSource {
  readonly workspaceId: string
  readonly projectId: string
  readonly conversationId: string
}
/** 段内 UTF-16 半开区间，可直接用于 JS 原文切片；不接受 HTML 高亮。 */
export interface SearchMatchRange { readonly start: number; readonly end: number }
/** 各来源只接受其自身业务标识，不接受 URL、路径或 CSS selector。 */
export type CloudSearchLocator =
  | { readonly kind: "shared_message"; readonly conversationId: string; readonly sequence: number | null }
  | { readonly kind: "knowledge"; readonly knowledgeId: string; readonly versionId: string }
  | { readonly kind: "task"; readonly taskId: string }
/** 每页最多 20 条，摘录最多 160 字；范围名称来自本次服务端授权。 */
export interface CloudSearchHit {
  readonly kind: CloudSearchKind
  readonly key: string
  readonly workspaceId: string
  readonly workspaceName: string
  readonly projectId: string | null
  readonly projectName: string | null
  readonly title: string
  readonly updatedAtMs: number
  readonly snippet: string
  readonly matchRanges: readonly SearchMatchRange[]
  readonly locator: CloudSearchLocator
}
/** 游标只续读一个来源，不携带或延长权限。 */
export interface GlobalSearchAfter { readonly source: CloudSearchKind; readonly cursor: string }
export interface GlobalSearchRequest {
  readonly query: string
  readonly workspaceId?: string
  readonly projectId?: string
  readonly types?: readonly CloudSearchKind[]
  readonly after?: GlobalSearchAfter
  readonly cachedSources?: readonly CachedSearchSource[]
}
/** 无匹配与来源未准备/不可用分别表达，禁止以空成功隐藏 ES 故障。 */
export interface CloudSearchSourceStatus {
  readonly source: CloudSearchKind
  readonly state: "ready" | "updating" | "unavailable"
  readonly message: string
}
export interface CloudSearchGroup {
  readonly source: CloudSearchKind
  readonly items: readonly CloudSearchHit[]
  readonly nextAfter: string | null
}
export interface GlobalSearchResponse {
  readonly groups: readonly CloudSearchGroup[]
  readonly sources: readonly CloudSearchSourceStatus[]
  readonly authorizedCachedSources: readonly CachedSearchSource[]
  readonly authorizedWorkspaceIds: readonly string[]
}
