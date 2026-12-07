/**
 * 【功能定义】个人工作台视图状态、草稿、图片附件与偏好持久化纯数据契约。
 * 【协作边界】零 Node/Electron 依赖，供后端 `PersonalStore`、Electron Preload 与前端 `workbench-ui/personal` 共用。
 */
export const MAX_DRAFT_ANNOTATIONS = 20
export const MAX_DRAFT_ANNOTATION_TEXT_CHARS = 4000
export const MAX_DRAFT_ANNOTATION_COMMENT_CHARS = 2000
export const MAX_DRAFT_ANNOTATION_SOURCE_CHARS = 512

export const IMAGE_ATTACHMENT_MAX_EDGE = 2000
export const MAX_DRAFT_IMAGES = 6
export const MAX_SINGLE_IMAGE_BYTES = 4 * 1024 * 1024
export const MAX_TOTAL_IMAGE_BYTES = 5 * 1024 * 1024
export const SUPPORTED_DRAFT_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const
export type DraftImageMimeType = (typeof SUPPORTED_DRAFT_IMAGE_MIME_TYPES)[number]

export interface DraftImage {
  readonly id: string
  readonly name: string
  readonly mimeType: DraftImageMimeType
  readonly sizeBytes: number
  readonly width?: number
  readonly height?: number
}

export interface DraftAnnotation {
  readonly id: string
  readonly selectedText: string
  readonly comment?: string
  readonly sourceLabel?: string
}

export type ImagePreviewData = {
  readonly bytes: Uint8Array
  readonly mimeType: string
}

export type DraftImageInput = {
  readonly bytes: Uint8Array
  readonly mimeType: string
  readonly name?: string
  readonly width?: number
  readonly height?: number
}

export type PersonalKey =
  | { kind: "account" }
  | { kind: "workspace"; workspaceId: string }
  | { kind: "projectNavigation"; workspaceId: string; projectId: string }
  | { kind: "projectDraft"; workspaceId: string; projectId: string }
  | { kind: "conversation"; workspaceId: string | null; projectId: string | null; conversationId: string }
  | { kind: "sessionWorkspace"; workspaceId: string | null; projectId: string | null; conversationId: string }

export type AccountPersonal = { workspaceId: string | null; activeView?: "workspace" | "solo" }

export type WorkspacePersonal = {
  projectId: string | null
  panels: Record<"left" | "right", { open: boolean; width: number }>
}

export type ProjectPage =
  | { kind: "new" | "board" | "tasks" | "info" | "knowledge" }
  | { kind: "conversation"; conversationId: string }
  | { kind: "task"; taskId: string }

export type ProjectNavigationPersonal = {
  page: ProjectPage
  expandedMembers: readonly string[]
  selfCollapsed: boolean
}

export type ProjectDraftPersonal = {
  directoryPath: string | null
  draftText: string
  referenceIds?: readonly string[]
  revision?: number
  selectionStart?: number
  selectionEnd?: number
}

/** 与协作服务端 HistoryMessage 结构对齐的本机同步缓存消息形状。 */
export interface SyncedHistoryMessage {
  readonly sequence: number
  readonly type: "user" | "assistant" | "tool_summary" | "status"
  readonly occurredAtMs: number
  readonly payload: string
}

export type ConversationSyncCache = {
  syncedSequence: number
  syncedAtMs: number
  messages: readonly SyncedHistoryMessage[]
  cacheTruncated?: boolean
}

export interface PersonalTimelineScroll {
  readonly anchorEntryId: string | null
  readonly offsetPx: number
  readonly following: boolean
  readonly seenContentRevision: number | null
}

export const MAX_SENT_IMAGE_RECORDS = 50

export interface PersonalConversationDraft {
  readonly text: string
  readonly selectionStart: number
  readonly selectionEnd: number
  readonly revision: number
  readonly referenceIds: readonly string[]
  readonly attachmentIds: readonly string[]
  readonly annotations?: readonly DraftAnnotation[]
  readonly images?: readonly DraftImage[]
}

export type ConversationPersonal = {
  readonly scroll: PersonalTimelineScroll
  readonly expandedTools: readonly string[]
  readonly expandedOutputs: readonly string[]
  readonly draft: PersonalConversationDraft
  localDirectoryPath: string | null
  providerId?: string | null
  readonly customTitle?: string
  readonly sentImages?: Readonly<Record<string, readonly DraftImage[]>>
  syncCache: ConversationSyncCache | null
}

export const EMPTY_CONVERSATION_PERSONAL: ConversationPersonal = {
  scroll: { anchorEntryId: null, offsetPx: 0, following: true, seenContentRevision: null },
  expandedTools: [],
  expandedOutputs: [],
  draft: { text: "", selectionStart: 0, selectionEnd: 0, revision: 0, referenceIds: [], attachmentIds: [], annotations: [], images: [] },
  localDirectoryPath: null,
  syncCache: null,
}

export type PersonalProjectView = {
  dockOpen: boolean
  dockWidthPx: number
  panel: "files" | "changes"
  selectedPath: string | null
  fileTabs: readonly { path: string; name: string }[]
  activeFilePath: string | null
  selectedChanges: readonly { path: string; version: string }[]
  commitMessage: string
}

export type ProjectPersonal = {
  view: PersonalProjectView
  expanded: readonly string[]
  centralPaths: readonly string[]
  activeCentral: string | null
  diffPath: string | null
}

export type ProjectPersonalRecord = {
  personal: ProjectPersonal
  positions: readonly { area: "central" | "dock" | "tree"; path: string; top: number; left: number }[]
}

export type PersonalValue =
  | AccountPersonal
  | WorkspacePersonal
  | ProjectNavigationPersonal
  | ProjectDraftPersonal
  | ConversationPersonal
  | ProjectPersonalRecord

export type PersonalRead = {
  revision: number
  data: PersonalValue | null
}

export type PersonalResult<T> = { ok: true; value: T } | { ok: false; message: string }

/** 服务域、账号与存储位置由本机宿主确定，页面只能读写已授权范围。 */
export interface PersonalHost {
  load(key: PersonalKey): Promise<PersonalResult<PersonalRead>>
  save(key: PersonalKey, revision: number, value: PersonalValue): Promise<PersonalResult<null>>
  renameConversation(key: Extract<PersonalKey, { kind: "conversation" }>, title: string): Promise<PersonalResult<string>>
  onCloseRequested(listener: () => Promise<boolean>): () => void
}
