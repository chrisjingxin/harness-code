/**
 * 【功能定义】本机多代理执行契约：作用域、准备绑定、附件/图片、轮次队列、代码快照与实时流事件。
 * 【协作边界】仅依赖 `@workbench/acp-runtime/types` 纯类型，零 Node/Electron/团队依赖。
 */
import type {
  AcpAgentList,
  LocalAcpElicitationAnswer,
  LocalAcpElicitationRequest,
  LocalAcpPermission,
  LocalAcpSessionState,
  LocalAcpTool,
} from "@workbench/acp-runtime/types"
import type { DraftImage, DraftImageInput, ImagePreviewData } from "./personal.js"
import type { LocalResult } from "./result.js"

export type LocalDirectoryStatus = "checking" | "ready" | "confirmation-required" | "invalid" | "unavailable"

export type LocalExecutionAvailability = {
  readonly available: boolean
  readonly reason?: string
  readonly directoryStatus?: LocalDirectoryStatus
  readonly knowledgeStatus?: LocalKnowledgeContextStatus
}

export type LocalKnowledgeContextStatus = {
  readonly code: string
  readonly message: string
}

export type LocalExecutionScope = {
  readonly accountId: string
  readonly workspaceId: string | null
  readonly projectId: string | null
  readonly conversationId: string
}

export type LocalExecutionBinding = LocalExecutionAvailability & {
  readonly bindingId: string
  readonly providerId?: string
}

export type LocalExecutionPreparation = LocalResult<LocalExecutionBinding> & {
  readonly directoryStatus: LocalDirectoryStatus
}

type VisibleSessionFields =
  | "connected"
  | "modes"
  | "currentModeId"
  | "models"
  | "configOptions"
  | "availableCommands"
  | "plans"
  | "usage"
  | "restoreStatus"
  | "setupDiagnostics"

export type LocalExecutionSessionState<TTeamAsset = unknown> =
  Pick<LocalAcpSessionState, Extract<keyof LocalAcpSessionState, VisibleSessionFields>> & {
    readonly providerId: string
    readonly sessionTitle?: string | null
    readonly supportsImagePrompt?: boolean
    readonly teamAssets?: readonly TTeamAsset[]
  }

export type LocalExecutionRunSummary = {
  readonly durationMs?: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedTokens?: number
  readonly usageIncomplete?: boolean
  readonly agentName?: string
  readonly completedAtMs?: number
  readonly backendRunId?: string
  readonly forkRecordId?: string
}

export interface RuntimeInspectionModelProfile {
  readonly id: string
  readonly label: string
  readonly provider: string
  readonly model: string
  readonly contextWindowTokens?: number | null
  readonly isDefault?: boolean
  readonly available?: boolean
  readonly unavailableReason?: string | null
  readonly capabilities?: readonly string[]
}

export interface RuntimeInspectionModelsSection {
  readonly available: boolean
  readonly reason?: string | null
  readonly defaultProfileId: string | null
  readonly selectedProfileId: string | null
  readonly threadBindingLabel?: string | null
  readonly profiles: readonly RuntimeInspectionModelProfile[]
}

export interface RuntimeInspectionMcpServer {
  readonly name: string
  readonly transport?: string | null
  readonly status: string
  readonly toolNames: readonly string[]
  readonly toolCount: number
  readonly source?: string | null
  readonly error?: string | null
}

export interface RuntimeInspectionMcpSection {
  readonly servers: readonly RuntimeInspectionMcpServer[]
  readonly totalTools: number
  readonly diagnostics: readonly string[]
}

export interface RuntimeInspectionSkillItem {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly source: string
  readonly enabled: boolean
  readonly userInvocable: boolean
  readonly argumentHint?: string | null
}

export interface RuntimeInspectionSkillsSection {
  readonly snapshotId?: string | null
  readonly count: number
  readonly skills: readonly RuntimeInspectionSkillItem[]
  readonly diagnostics: readonly string[]
}

export interface RuntimeInspectionAgentItem {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly source: string
  readonly modelProfileId?: string | null
  readonly approvalMode?: string | null
  readonly readonly?: boolean
  readonly tools?: readonly string[]
}

export interface RuntimeInspectionAgentsSection {
  readonly snapshotId?: string | null
  readonly agents: readonly RuntimeInspectionAgentItem[]
  readonly diagnostics: readonly string[]
}

export interface RuntimeInspectionStatusSection {
  readonly connected: boolean
  readonly providerId: string
  readonly providerLabel: string
  readonly agentVersion?: string | null
  readonly workspace?: string | null
  readonly nativeSessionId?: string | null
  readonly approvalMode?: string | null
  readonly defaultApprovalMode?: string | null
  readonly workflow?: string | null
  readonly sessionBusy: boolean
  readonly echoMode: boolean
  readonly startupError?: string | null
  readonly diagnosticsLevel?: string | null
  readonly configPaths: readonly string[]
  readonly explicitConfigPath?: string | null
  readonly capabilities: readonly string[]
}

export interface RuntimeInspectionSnapshot {
  readonly inspectedAtMs: number
  readonly extensionSupported: boolean
  readonly degradedReason?: string | null
  readonly models: RuntimeInspectionModelsSection
  readonly mcp: RuntimeInspectionMcpSection
  readonly skills: RuntimeInspectionSkillsSection
  readonly agents: RuntimeInspectionAgentsSection
  readonly status: RuntimeInspectionStatusSection
}

export type LocalExecutionAttachment = {
  readonly label: string
  readonly kind: "file" | "directory"
  readonly path?: string
}

export type LocalExecutionReceipt =
  | {
      readonly status: "accepted"
      readonly turnId: string
      readonly canSteer?: boolean
      readonly attachments?: readonly LocalExecutionAttachment[]
      readonly knowledgeStatus?: LocalKnowledgeContextStatus
    }
  | { readonly status: "rejected"; readonly reason: string; readonly unavailableReferenceId?: string }

export type LocalSteerInput =
  | { readonly kind: "draft"; readonly requestId: string; readonly text: string }
  | { readonly kind: "queued"; readonly requestId: string }

export function isSteerText(text: string): boolean {
  return Boolean(text.trim()) && !/^\/[a-z][\w-]*(?:\s|$)/i.test(text.trimStart())
}

export type QueuedPrompt = {
  readonly requestId: string
  readonly text: string
  readonly referenceIds: readonly string[]
  readonly attachments: readonly string[]
  readonly images?: readonly DraftImage[]
}

export type PromptQueueRecord = { readonly items: readonly QueuedPrompt[]; readonly starting?: string }
export type PromptQueueView = PromptQueueRecord & { readonly revision: number; readonly paused: boolean; readonly pausedReason?: string }
export type PromptQueueAction =
  | { readonly kind: "read" }
  | { readonly kind: "add"; readonly bindingId: string; readonly item: QueuedPrompt }
  | { readonly kind: "edit"; readonly requestId: string; readonly text: string }
  | { readonly kind: "remove"; readonly requestId: string }
  | { readonly kind: "resume"; readonly bindingId: string }

export const MAX_QUEUED_PROMPTS = 20
export const MAX_PROMPT_QUEUE_BYTES = 256 * 1024
export const MAX_QUEUED_PROMPT_CHARS = 16_384

export type CodeCheckpointAction =
  | { kind: "history" }
  | { kind: "changes"; turnId: string }
  | { kind: "diff"; turnId: string; path: string }
  | { kind: "preview"; turnId: string; target: "base" | "post" | "guard"; guardId?: string }
  | { kind: "restore"; token: string }

export type CodeCheckpointFileChange = {
  readonly path: string
  readonly oldPath?: string
  readonly added: number | null
  readonly removed: number | null
}

export type CodeCheckpointTurn = {
  turnId: string
  ordinal: number
  createdAtMs: number
  status: "completed" | "cancelled" | "failed"
  unavailable?: string
  files?: readonly CodeCheckpointFileChange[]
  guards: readonly { id: string; createdAtMs: number }[]
}

export type CodeCheckpointReply =
  | { kind: "history"; turns: readonly CodeCheckpointTurn[]; restoreBlocked?: string }
  | { kind: "changes"; files: readonly CodeCheckpointFileChange[] }
  | { kind: "diff"; text: string; truncated: boolean }
  | { kind: "preview"; token: string; paths: readonly string[] }
  | { kind: "restored"; paths: readonly string[]; failure?: string }

export type LocalExecutionUploadNotice = {
  readonly scope: LocalExecutionScope
  readonly turnId: string
  readonly kind: "upload"
  readonly failure?: string
  readonly sharingStopped?: boolean
  readonly firstSequence?: number
  readonly syncedSequence?: number
}

export type LocalExecutionSessionStateNotice = {
  readonly scope: LocalExecutionScope
  readonly bindingId: string
  readonly kind: "session-state"
  readonly state: LocalExecutionSessionState
}

export type LocalExecutionElicitationNotice = {
  readonly scope: LocalExecutionScope
  readonly bindingId: string
  readonly kind: "elicitation"
  readonly request: LocalAcpElicitationRequest | null
}

export type LocalExecutionTool = Omit<LocalAcpTool, "rawMeta"> & { readonly parentToolCallId?: string }
export type LocalExecutionPermission = Omit<LocalAcpPermission, "rawMeta" | "tool" | "options"> & {
  readonly tool?: LocalExecutionTool
  readonly options: readonly (Omit<LocalAcpPermission["options"][number], "rawMeta"> & {
    readonly scope?: "once" | "thread" | "project"
  })[]
}

export type LocalExecutionNotice =
  | LocalExecutionUploadNotice
  | LocalExecutionSessionStateNotice
  | LocalExecutionElicitationNotice
  | { readonly scope: LocalExecutionScope; readonly bindingId: string; readonly kind: "context-tool"; readonly requestId: string; readonly tool: LocalExecutionTool }
  | { readonly scope: LocalExecutionScope; readonly kind: "prompt-queue"; readonly queue: PromptQueueView }
  | { readonly scope: LocalExecutionScope; readonly bindingId: string; readonly kind: "steered"; readonly turnId: string; readonly requestId: string; readonly text: string }
  | ({
      readonly scope: LocalExecutionScope
      readonly bindingId: string
      readonly turnId: string
    } & (
      | { readonly kind: "accepted"; readonly requestId: string; readonly text: string; readonly queued?: boolean; readonly canSteer?: boolean; readonly referenceIds?: readonly string[]; readonly attachments?: readonly LocalExecutionAttachment[]; readonly images?: readonly DraftImage[]; readonly knowledgeStatus?: LocalKnowledgeContextStatus }
      | { readonly kind: "text"; readonly sequence: number; readonly text: string; readonly messageId?: string }
      | { readonly kind: "thought"; readonly sequence: number; readonly text: string }
      | { readonly kind: "tool"; readonly sequence: number; readonly tool: LocalExecutionTool }
      | { readonly kind: "permission"; readonly sequence: number; readonly request: LocalExecutionPermission | null }
      | { readonly kind: "finished"; readonly sequence: number; readonly failure?: string; readonly cancelled?: boolean; readonly availability: LocalExecutionAvailability; readonly ephemeral?: boolean; readonly runSummary?: LocalExecutionRunSummary }
    ))

export interface LocalExecutionHost {
  listProviders(): Promise<LocalResult<AcpAgentList>>
  inspectRuntime?(scope?: LocalExecutionScope | null): Promise<LocalResult<RuntimeInspectionSnapshot>>
  authorizeDirectory?(path: string): Promise<LocalResult<string>>
  authorizeAttachments?(kind: "file" | "directory", paths: readonly string[]): Promise<LocalResult<readonly string[]>>
  promptQueue(scope: LocalExecutionScope, action: PromptQueueAction): Promise<LocalResult<PromptQueueView>>
  steer(scope: LocalExecutionScope, bindingId: string, turnId: string, input: LocalSteerInput): Promise<LocalResult<null>>
  prepare(scope: LocalExecutionScope, directory: string, providerId?: string): Promise<LocalExecutionPreparation>
  confirmDirectory(scope: LocalExecutionScope): Promise<LocalResult<boolean>>
  stageImage(scope: LocalExecutionScope, input: DraftImageInput): Promise<LocalResult<DraftImage>>
  readImage(scope: LocalExecutionScope, imageId: string): Promise<LocalResult<ImagePreviewData>>
  removeStagedImage(scope: LocalExecutionScope, imageId: string): Promise<LocalResult<null>>
  send(
    scope: LocalExecutionScope,
    bindingId: string,
    requestId: string,
    text: string,
    referenceIds?: readonly string[],
    attachments?: readonly string[],
    images?: readonly DraftImage[],
  ): Promise<LocalResult<LocalExecutionReceipt>>
  cancel(scope: LocalExecutionScope, bindingId: string, turnId: string): Promise<LocalResult<null>>
  answerPermission(scope: LocalExecutionScope, bindingId: string, turnId: string, requestId: string, optionId: string): Promise<LocalResult<null>>
  setMode(scope: LocalExecutionScope, bindingId: string, modeId: string): Promise<LocalResult<null>>
  setConfigOption(scope: LocalExecutionScope, bindingId: string, configId: string, value: string | boolean): Promise<LocalResult<null>>
  answerElicitation(scope: LocalExecutionScope, bindingId: string, requestId: string, answer: LocalAcpElicitationAnswer): Promise<LocalResult<null>>
  codeCheckpoint(scope: LocalExecutionScope, action: CodeCheckpointAction): Promise<LocalResult<CodeCheckpointReply>>
  onNotice(listener: (notice: LocalExecutionNotice) => void): () => void
}

export function localExecutionKey(scope: LocalExecutionScope): string {
  return JSON.stringify([scope.accountId, scope.conversationId])
}
