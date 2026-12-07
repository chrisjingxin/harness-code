/**
 * 【功能定义】Electron 主进程与渲染进程之间的本机执行 IPC 端口契约。
 * 【协作边界】核心执行契约复用 `@workbench/local-core/contracts`，并叠加桌面团队上下文类型注解。
 */
import type {
  LocalExecutionAvailability as CoreLocalExecutionAvailability,
  LocalExecutionBinding as CoreLocalExecutionBinding,
  LocalExecutionHost,
  LocalExecutionPreparation as CoreLocalExecutionPreparation,
} from "@workbench/local-core/contracts"
import type { KnowledgeContextStatus } from "./workbench-context-host.js"

export {
  isSteerText,
  localExecutionKey,
  MAX_PROMPT_QUEUE_BYTES,
  MAX_QUEUED_PROMPTS,
} from "@workbench/local-core/contracts"
export type {
  CodeCheckpointAction,
  CodeCheckpointFileChange,
  CodeCheckpointReply,
  CodeCheckpointTurn,
  DraftImageInput,
  ImagePreviewData,
  LocalDirectoryStatus,
  LocalExecutionAttachment,
  LocalExecutionElicitationNotice,
  LocalExecutionNotice,
  LocalExecutionPermission,
  LocalExecutionReceipt,
  LocalExecutionRunSummary as ExecutionRunSummary,
  LocalExecutionScope,
  LocalExecutionSessionState,
  LocalExecutionSessionStateNotice,
  LocalExecutionTool,
  LocalExecutionUploadNotice,
  LocalSteerInput,
  PromptQueueAction,
  PromptQueueRecord,
  PromptQueueView,
  QueuedPrompt,
} from "@workbench/local-core/contracts"

export type LocalExecutionAvailability = CoreLocalExecutionAvailability & {
  readonly knowledgeStatus?: KnowledgeContextStatus
}
export type LocalExecutionBinding = CoreLocalExecutionBinding & {
  readonly knowledgeStatus?: KnowledgeContextStatus
}
export type LocalExecutionPreparation = CoreLocalExecutionPreparation
export type DesktopLocalExecutionHost = LocalExecutionHost
