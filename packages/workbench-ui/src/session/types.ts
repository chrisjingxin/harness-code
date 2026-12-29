/** 单机会话装配所需的受控数据、执行端口和可选扩展槽。 */
import type { ReactNode } from "react"
import type { AcpAgentList, LocalAcpElicitationAnswer } from "@workbench/acp-runtime/types"
import type { AcpExecutionView } from "../acp/index.js"
import type {
  CodeCheckpointAction, CodeCheckpointReply, ConversationScope, ConversationFileTarget, DirectoryScope,
  DraftImage, DraftImageInput, ExecutionAvailability, ImagePreviewData, PromptQueueAction, PromptQueueView,
  WorkbenchSessionFeatures,
} from "../contracts/index.js"
import type {
  ConversationActions, ConversationMentionGroup, ConversationReferenceView, ConversationRevealTarget,
  ConversationSendResult, ConversationTimelineEntry, ConversationViewChange, ConversationViewState,
} from "../conversation/index.js"
import type { DirectoryActionAvailability, DirectoryChangesView, DirectoryFileView } from "../directory/index.js"
import type { RenderingActions } from "../rendering/index.js"
import type { TraceViewProps } from "../trace/index.js"

export type { WorkbenchSessionFeatures }

/** 页面只消费执行视图与用户动作。正式装配负责按原范围提交已受理的草稿修订。 */
export interface AgentSessionPort {
  getAvailability(conversationId: string): ExecutionAvailability
  codeCheckpoint?(conversationId: string, action: CodeCheckpointAction): Promise<CodeCheckpointReply>
  confirmDirectory?(conversationId: string): Promise<void>
  readonly textOnly?: boolean
  readonly commitsAcceptedDraft?: boolean
  getView?(conversationId: string): AcpExecutionView | undefined
  getPromptQueue?(conversationId: string): PromptQueueView | undefined
  promptQueue?(conversationId: string, action: Exclude<PromptQueueAction, { kind: "add" | "resume" }> | { kind: "resume" }): Promise<void>
  steerQueued?(conversationId: string, requestId: string): Promise<void>
  getProviders?(): AcpAgentList | undefined
  refreshProviders?(): Promise<AcpAgentList | undefined>
  clearEntries?(conversationId: string): void
  getSelectedProviderId?(conversationId: string): string | undefined
  selectProvider?(conversationId: string, providerId: string): Promise<void>
  setMode?(conversationId: string, modeId: string): Promise<void>
  setConfigOption?(conversationId: string, configId: string, value: string | boolean): Promise<void>
  answerElicitation?(conversationId: string, requestId: string, answer: LocalAcpElicitationAnswer): Promise<void>
  send?(input: AgentSessionSendInput): Promise<ConversationSendResult>
  cancel?(conversationId: string): Promise<void>
  stageImage?(input: DraftImageInput): Promise<DraftImage>
  readImage?(imageId: string): Promise<ImagePreviewData | null>
  removeStagedImage?(imageId: string): Promise<void>
  answerPermission?(conversationId: string, id: string, optionId: string): Promise<void>
}


/** 一次发送携带原草稿修订，其作用域由应用端口绑定。 */
export type AgentSessionSendInput = {
  readonly conversationId: string
  readonly directoryPath: string | null
  readonly draftRevision: number
  readonly text: string
  readonly referenceIds: readonly string[]
  readonly attachmentIds: readonly string[]
  readonly images?: readonly DraftImage[]
  readonly queue?: boolean
  readonly steer?: boolean
}

/** 新会话准备页在登记会话之前由应用保存的草稿与目录。 */
export type NewSessionDraft = {
  readonly directoryPath: string | null
  readonly draftText: string
  readonly providerId?: string | null
  readonly referenceIds: readonly string[]
  readonly revision: number
  readonly selectionStart: number
  readonly selectionEnd: number
}

/** 输入区用于标记尚未登记的会话草稿，仅用于本机 UI。 */
export const NEW_SESSION_DRAFT_ID = "new-session-draft"
export type DirectoryGitSummary = {
  readonly isGitRepository: boolean
  readonly loading: boolean
  readonly branch: string | null
  readonly head?: string
  readonly upstream?: { readonly remote: string; readonly branch: string; readonly ahead: number; readonly behind: number }
  readonly changedCount: number
  readonly error?: string
}

export type CentralFileTabItem = {
  readonly path: string
  readonly name: string
}

export type SessionCentralFilesState = {
  readonly uiScope: DirectoryScope
  readonly tabs: readonly CentralFileTabItem[]
  readonly activeCentral: string | null
  readonly mode?: "code" | "diff"
  readonly targetLocation?: { readonly path: string; readonly line: number; readonly endLine?: number; readonly seq: number } | null
  readonly files: Readonly<Record<string, DirectoryFileView>>
  readonly changes?: DirectoryChangesView
  readonly refreshGate: DirectoryActionAvailability
  readonly positions: Readonly<Record<string, { area: "central" | "dock" | "tree"; path: string; top: number; left: number }>>
  readonly rendering: RenderingActions
  readonly onSelectConversation: () => void
  readonly onSelectFile: (path: string) => void
  readonly onCloseFile: (path: string) => void
  readonly onRefreshFile: (path: string) => void
  readonly onSetMode?: (mode: "code" | "diff") => void
  readonly onOpenDiffFile?: (path: string) => void
  readonly onSaveScroll: (area: "central" | "dock" | "tree", path: string, top: number, left: number) => void
}

export type SessionCentralTabBarProps = {
  readonly state?: SessionCentralFilesState
  readonly showTrace?: boolean
  readonly traceActive?: boolean
  readonly traceSpanCount?: number
  readonly onSelectConversation?: () => void
  readonly onSelectTrace?: () => void
  readonly onSelectFile?: (path: string) => void
}

/** 应用可以注入横幅、动作、提及候选和时间线增强。 */
export type AgentSessionExtensions = {
  readonly headerSlot?: ReactNode
  readonly topBannerSlot?: ReactNode
  readonly floatingActionSlot?: ReactNode
  readonly composerExtraSlot?: ReactNode
  readonly extraDiagnostics?: readonly string[]
  readonly extraStatusText?: string
  readonly mentionBadgeLabel?: string
  readonly mentionGroups?: readonly ConversationMentionGroup[]
  readonly references?: readonly ConversationReferenceView[]
  readonly onReferenceAction?: ConversationActions["onReferenceAction"]
  readonly onRequestMentionCandidates?: ConversationActions["onRequestMentionCandidates"]
  readonly onSelectMentionCandidate?: ConversationActions["onSelectMentionCandidate"]
  readonly transformEntries?: (entries: readonly ConversationTimelineEntry[]) => readonly ConversationTimelineEntry[]
}

export type AgentSessionPageProps = {
  readonly revealTarget?: ConversationRevealTarget | null
  readonly scope: ConversationScope
  readonly visible: boolean
  readonly title?: string
  readonly fileTarget?: ConversationFileTarget | null
  readonly directoryPath: string | null
  readonly recentDirectories?: readonly string[]
  readonly gitSummary?: DirectoryGitSummary | null
  readonly entries: readonly ConversationTimelineEntry[]
  readonly contentRevision: number
  readonly viewState: ConversationViewState
  readonly execution: AgentSessionPort
  readonly rendering: RenderingActions
  readonly extensions?: AgentSessionExtensions
  readonly centralFiles?: SessionCentralFilesState
  readonly features?: WorkbenchSessionFeatures
  readonly trace?: TraceViewProps
  readonly onForkTurn?: (turnId: string) => Promise<void> | void
  readonly forkBusy?: boolean
  readonly onChooseDirectory?: () => void
  readonly onSelectDirectory?: (directoryPath: string) => void
  readonly onChooseLocalFiles?: () => void
  readonly onChooseLocalDirectories?: () => void
  readonly onOpenChangesPanel?: () => void
  readonly onRefreshGitStatus?: () => void
  readonly onViewChange: (scope: ConversationScope, change: ConversationViewChange) => void
  readonly onCapabilitySelect?: ConversationActions["onCapabilitySelect"]
  readonly onRequestFileCandidates?: ConversationActions["onRequestFileCandidates"]
  readonly onOpenFile?: ConversationActions["onOpenFile"]
}

