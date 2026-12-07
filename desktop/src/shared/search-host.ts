/**
 * 桌面搜索与本机固定材料的唯一纯数据契约。线上部分衍生自 client/types，供 main/preload/renderer 共用。
 * 不接受账号、origin、任意磁盘路径或 HTML；身份与事实读取由主进程注入。
 */
import type { CloudSearchHit, CloudSearchKind, CloudSearchLocator, CollaborationResult, GlobalSearchRequest } from "@workbench/collaboration-client/types"
import type { LocalSearchLocator } from "@workbench/local-core/contracts"
export {
  isLocalReferenceInput,
  isLocalSearchLocator,
  type LocalFixedMaterial,
  type LocalMemoryLocator,
  type LocalMessageLocator,
  type LocalReferenceInput,
  type LocalSearchLocator,
} from "@workbench/local-core/contracts"

export type DesktopSearchKind = CloudSearchKind | "local_message" | "local_memory"
export type DesktopSearchLocator = CloudSearchLocator | LocalSearchLocator
export type DesktopSearchRequest = Omit<GlobalSearchRequest, "types" | "after" | "cachedSources"> & {
  readonly types?: readonly DesktopSearchKind[]
  readonly after?: { readonly source: DesktopSearchKind; readonly cursor: string }
}
export type DesktopSearchHit = Omit<CloudSearchHit, "kind" | "workspaceId" | "workspaceName" | "locator"> & {
  readonly kind: DesktopSearchKind
  readonly workspaceId: string | null
  readonly workspaceName: string | null
  readonly locator: DesktopSearchLocator
  readonly bodyAvailability: "local" | "cached" | "needs_sync" | "metadata_only"
  readonly historyTrimmed: boolean
}
export interface LocalSearchIndexStatus {
  readonly state: "ready" | "updating" | "unavailable"
  readonly documents: number
  readonly sources: number
  readonly incomplete: boolean
  readonly message: string
}
export interface DesktopSearchGroup { readonly source: DesktopSearchKind; readonly items: readonly DesktopSearchHit[]; readonly nextAfter: string | null }
export interface DesktopSearchResponse {
  readonly groups: readonly DesktopSearchGroup[]
  readonly sources: readonly { readonly source: DesktopSearchKind; readonly state: "ready" | "updating" | "unavailable"; readonly message: string }[]
  readonly indexStatus: LocalSearchIndexStatus
}
export interface SearchHost {
  query(input: DesktopSearchRequest): Promise<CollaborationResult<DesktopSearchResponse>>
  rebuildLocalIndex(): Promise<CollaborationResult<null>>
  onChanged(listener: (status: LocalSearchIndexStatus) => void): () => void
}
