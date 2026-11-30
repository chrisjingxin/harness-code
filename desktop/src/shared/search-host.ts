/**
 * 桌面搜索与本机固定材料的唯一纯数据契约。线上部分衍生自 client/types，供 main/preload/renderer 共用。
 * 不接受账号、origin、任意磁盘路径或 HTML；身份与事实读取由主进程注入。
 */
import type { CloudSearchHit, CloudSearchKind, CloudSearchLocator, CollaborationResult, GlobalSearchRequest, SearchMatchRange } from "@workbench/collaboration-client/types"

export type DesktopSearchKind = CloudSearchKind | "local_message" | "local_memory"
export interface LocalMessageLocator {
  readonly kind: "local_message"
  readonly conversationId: string
  readonly turnId: string | null
  readonly field: "title" | "user" | "assistant" | "followup" | "tool"
  readonly itemIndex: number | null
  readonly sourceRevision: string
}
export interface LocalMemoryLocator {
  readonly kind: "local_memory"
  readonly workspaceId: string
  readonly document: "team" | "personal"
  readonly paragraph: number
  readonly sourceRevision: string
}
export type LocalSearchLocator = LocalMessageLocator | LocalMemoryLocator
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
/** 原文选区使用来源原文 UTF-16 偏移；主进程必须重读 sourceRevision，不能接收 renderer 伪造正文。 */
export interface LocalReferenceInput { readonly locator: LocalSearchLocator; readonly range: SearchMatchRange | null }
export interface LocalFixedMaterial {
  readonly referenceId: string
  readonly title: string
  readonly locator: LocalSearchLocator
  readonly text: string
  readonly sha256: string
  readonly createdAtMs: number
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** 本机定位器的边界校验，不接受磁盘路径；序号与字段必须匹配。 */
export function isLocalSearchLocator(value: unknown): value is LocalSearchLocator {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const data = value as Record<string, unknown>
  if (typeof data.sourceRevision !== "string" || !/^[0-9a-f]{64}$/.test(data.sourceRevision)) return false
  if (data.kind === "local_memory") return Object.keys(data).every(key => ["kind", "workspaceId", "document", "paragraph", "sourceRevision"].includes(key))
    && typeof data.workspaceId === "string" && uuid.test(data.workspaceId) && ["team", "personal"].includes(String(data.document)) && Number.isSafeInteger(data.paragraph) && Number(data.paragraph) >= 0
  if (data.kind !== "local_message" || !Object.keys(data).every(key => ["kind", "conversationId", "turnId", "field", "itemIndex", "sourceRevision"].includes(key))
    || typeof data.conversationId !== "string" || !uuid.test(data.conversationId)) return false
  if (data.field === "title") return data.turnId === null && data.itemIndex === null
  if (typeof data.turnId !== "string" || !uuid.test(data.turnId)) return false
  if (data.field === "user" || data.field === "assistant") return data.itemIndex === null
  return (data.field === "followup" || data.field === "tool") && Number.isSafeInteger(data.itemIndex) && Number(data.itemIndex) >= 0
}

/** 固定材料只接受来源定位和原文选区，不接受伪造正文。 */
export function isLocalReferenceInput(value: unknown): value is LocalReferenceInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const data = value as Record<string, unknown>
  if (Object.keys(data).length !== 2 || !isLocalSearchLocator(data.locator)) return false
  if (data.range === null) return true
  if (!data.range || typeof data.range !== "object" || Array.isArray(data.range)) return false
  const range = data.range as Record<string, unknown>
  return Object.keys(range).length === 2 && Number.isSafeInteger(range.start) && Number(range.start) >= 0
    && Number.isSafeInteger(range.end) && Number(range.end) > Number(range.start)
}
