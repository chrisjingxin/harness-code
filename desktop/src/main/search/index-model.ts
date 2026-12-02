/** SQLite/worker 内部记录：事实来源 → 可定位片段 → 索引候选；不替代线上或桌面宿主 DTO。 */
import type { TextRange } from "./text.js"
import type { LocalSearchLocator } from "../../shared/search-host.js"
export type IndexedSourceKind = "local_message" | "cached_message" | "local_memory"
/** 定位数据只存业务标识；磁盘路径由来源 reader 持有，不放进搜索结果。 */
export type IndexLocator =
  | LocalSearchLocator
  | { readonly kind: "cached_message"; readonly workspaceId: string; readonly projectId: string; readonly conversationId: string; readonly sequence: number; readonly sourceRevision: string }
export interface IndexDocument {
  readonly key: string
  readonly sourceId: string
  readonly kind: IndexedSourceKind
  readonly workspaceId: string | null
  readonly projectId: string | null
  readonly conversationId: string | null
  readonly title: string
  readonly text: string
  readonly revision: string
  readonly updatedAtMs: number
  readonly historyTrimmed: boolean
  readonly locator: IndexLocator
}
export interface IndexQuery {
  readonly query: string
  readonly kinds?: readonly IndexedSourceKind[]
  readonly workspaceId?: string
  readonly projectId?: string
  readonly after?: string
  readonly limit?: number
}
export type IndexHit = Omit<IndexDocument, "text"> & {
  readonly snippet: string
  readonly matchRanges: readonly TextRange[]
  readonly tier: number
}
export interface IndexPage { readonly items: readonly IndexHit[]; readonly nextAfter: string | null; readonly incomplete: boolean }
export interface IndexStatus { readonly documents: number; readonly sources: number; readonly incomplete: boolean }
/** 来源整份替换，revision 同时标识此次持久化事实版本。 */
export interface IndexReplacement { readonly sourceId: string; readonly revision: string; readonly documents: readonly IndexDocument[] }
export type IndexCommand =
  | { readonly kind: "replace"; readonly value: IndexReplacement }
  | { readonly kind: "remove"; readonly sourceId: string }
  | { readonly kind: "query"; readonly value: IndexQuery }
  | { readonly kind: "reset" }
  | { readonly kind: "status" }
  | { readonly kind: "close" }
export type IndexReply = { readonly id: number; readonly ok: true; readonly value: IndexPage | IndexStatus | null }
  | { readonly id: number; readonly ok: false; readonly message: string }
