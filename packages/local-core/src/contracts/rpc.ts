/**
 * 【功能定义】Web HTTP/SSE 与桌面端共用的一体化个人工作台 RPC 方法签名表与推送事件契约。
 * 【协作边界】纯 TypeScript 类型定义，零传输实现细节。
 */
import type { AcpAgentList, LocalAcpElicitationAnswer } from "@workbench/acp-runtime/types"
import type { PersonalAccountProfile, PersonalAuthState } from "./auth.js"
import type {
  CreateLocalConversationInput,
  ForkLocalConversationInput,
  LocalConversationDetail,
  LocalConversationRecord,
  LocalConversationsListFilter,
  LocalFixedMaterial,
  LocalReferenceInput,
  MarkLocalConversationPublishedInput,
  UpdateLocalConversationBindingPatch,
} from "./local-conversations.js"
import type { FsBrowseResult, LocalDirectoryHost } from "./local-directory.js"
import type {
  CodeCheckpointAction,
  CodeCheckpointReply,
  LocalExecutionNotice,
  LocalExecutionPreparation,
  LocalExecutionReceipt,
  LocalExecutionScope,
  LocalSteerInput,
  PromptQueueAction,
  PromptQueueView,
  RuntimeInspectionSnapshot,
} from "./local-execution.js"
import type { DraftImage, DraftImageInput, ImagePreviewData, PersonalKey, PersonalRead, PersonalResult, PersonalValue } from "./personal.js"
import type { LocalResult } from "./result.js"
import type { TraceLoadResult } from "./trace.js"

export type PersonalRpcMethodMap = {
  "auth.getState": { params: undefined; result: LocalResult<PersonalAuthState> }
  "auth.refreshIdentity": { params: undefined; result: LocalResult<PersonalAccountProfile> }
  "auth.listDemoUsers": { params: undefined; result: LocalResult<{ readonly users: readonly PersonalAccountProfile[] }> }
  "auth.signIn": { params: { readonly userNo: string }; result: LocalResult<PersonalAccountProfile> }
  "auth.signOut": { params: undefined; result: LocalResult<null> }

  "localConversations.createLocalReference": { params: { readonly input: LocalReferenceInput }; result: LocalResult<LocalFixedMaterial> }
  "localConversations.readLocalReference": { params: { readonly referenceId: string }; result: LocalResult<LocalFixedMaterial> }
  "localConversations.list": { params: { readonly filter?: LocalConversationsListFilter }; result: LocalResult<readonly LocalConversationRecord[]> }
  "localConversations.get": { params: { readonly conversationId: string }; result: LocalResult<LocalConversationDetail> }
  "localConversations.create": { params: { readonly input: CreateLocalConversationInput }; result: LocalResult<LocalConversationRecord> }
  "localConversations.forkFromTurn": { params: { readonly input: ForkLocalConversationInput }; result: LocalResult<LocalConversationRecord> }
  "localConversations.rename": { params: { readonly conversationId: string; readonly title: string }; result: LocalResult<LocalConversationRecord> }
  "localConversations.updateWorkspace": { params: { readonly conversationId: string; readonly workspaceId: string | null }; result: LocalResult<LocalConversationRecord> }
  "localConversations.updateBinding": { params: { readonly conversationId: string; readonly patch: UpdateLocalConversationBindingPatch }; result: LocalResult<LocalConversationRecord> }
  "localConversations.markPublished": { params: { readonly conversationId: string; readonly binding: MarkLocalConversationPublishedInput }; result: LocalResult<LocalConversationRecord> }
  "localConversations.markSharingStopped": { params: { readonly conversationId: string; readonly stoppedAtMs?: number }; result: LocalResult<LocalConversationRecord> }
  "localConversations.setArchived": { params: { readonly conversationId: string; readonly archived: boolean }; result: LocalResult<LocalConversationRecord> }
  "localConversations.setPinned": { params: { readonly conversationId: string; readonly pinned: boolean }; result: LocalResult<LocalConversationRecord> }
  "localConversations.revealDirectory": { params: { readonly conversationId: string }; result: LocalResult<null> }
  "localConversations.remove": { params: { readonly conversationId: string }; result: LocalResult<null> }

  "localExecution.listProviders": { params: undefined; result: LocalResult<AcpAgentList> }
  "localExecution.inspectRuntime": { params: { readonly scope?: LocalExecutionScope | null } | undefined; result: LocalResult<RuntimeInspectionSnapshot> }
  "localExecution.authorizeDirectory": { params: { readonly path: string }; result: LocalResult<string> }
  "localExecution.authorizeAttachments": { params: { readonly paths: readonly string[]; readonly kind: "file" | "directory" }; result: LocalResult<readonly string[]> }
  "localExecution.promptQueue": { params: { readonly scope: LocalExecutionScope; readonly action: PromptQueueAction }; result: LocalResult<PromptQueueView> }
  "localExecution.steer": { params: { readonly scope: LocalExecutionScope; readonly bindingId: string; readonly turnId: string; readonly input: LocalSteerInput }; result: LocalResult<null> }
  "localExecution.prepare": { params: { readonly scope: LocalExecutionScope; readonly directory: string; readonly providerId?: string }; result: LocalExecutionPreparation }
  "localExecution.confirmDirectory": { params: { readonly scope: LocalExecutionScope }; result: LocalResult<boolean> }
  "localExecution.stageImage": { params: { readonly scope: LocalExecutionScope; readonly input: DraftImageInput }; result: LocalResult<DraftImage> }
  "localExecution.readImage": { params: { readonly scope: LocalExecutionScope; readonly imageId: string }; result: LocalResult<ImagePreviewData> }
  "localExecution.removeStagedImage": { params: { readonly scope: LocalExecutionScope; readonly imageId: string }; result: LocalResult<null> }
  "localExecution.send": {
    params: {
      readonly scope: LocalExecutionScope
      readonly bindingId: string
      readonly requestId: string
      readonly text: string
      readonly referenceIds?: readonly string[]
      readonly attachments?: readonly string[]
      readonly images?: readonly DraftImage[]
    }
    result: LocalResult<LocalExecutionReceipt>
  }
  "localExecution.cancel": { params: { readonly scope: LocalExecutionScope; readonly bindingId: string; readonly turnId: string }; result: LocalResult<null> }
  "localExecution.answerPermission": { params: { readonly scope: LocalExecutionScope; readonly bindingId: string; readonly turnId: string; readonly requestId: string; readonly optionId: string }; result: LocalResult<null> }
  "localExecution.setMode": { params: { readonly scope: LocalExecutionScope; readonly bindingId: string; readonly modeId: string }; result: LocalResult<null> }
  "localExecution.setConfigOption": { params: { readonly scope: LocalExecutionScope; readonly bindingId: string; readonly configId: string; readonly value: string | boolean }; result: LocalResult<null> }
  "localExecution.answerElicitation": { params: { readonly scope: LocalExecutionScope; readonly bindingId: string; readonly requestId: string; readonly answer: LocalAcpElicitationAnswer }; result: LocalResult<null> }
  "localExecution.codeCheckpoint": { params: { readonly scope: LocalExecutionScope; readonly action: CodeCheckpointAction }; result: LocalResult<CodeCheckpointReply> }

  "localDirectory.bindDirectory": { params: { readonly workspaceId: string | null; readonly projectId: string | null; readonly conversationKey: string; readonly directoryPath: string }; result: Awaited<ReturnType<LocalDirectoryHost["bindDirectory"]>> }
  "localDirectory.readDirectory": { params: { readonly workspaceId: string | null; readonly projectId: string | null; readonly conversationKey: string; readonly action: Parameters<LocalDirectoryHost["readDirectory"]>[3] }; result: Awaited<ReturnType<LocalDirectoryHost["readDirectory"]>> }

  "personal.load": { params: { readonly key: PersonalKey }; result: PersonalResult<PersonalRead> }
  "personal.save": { params: { readonly key: PersonalKey; readonly revision: number; readonly value: PersonalValue }; result: PersonalResult<null> }
  "personal.renameConversation": { params: { readonly key: Extract<PersonalKey, { kind: "conversation" }>; readonly title: string }; result: PersonalResult<string> }

  "fsBrowser.list": { params: { readonly path?: string; readonly mode?: "directories" | "all" }; result: LocalResult<FsBrowseResult> }
  "trace.load": { params: { readonly conversationId: string }; result: LocalResult<TraceLoadResult> }
}

export type PersonalRpcMethod = keyof PersonalRpcMethodMap

export type PersonalServerEvent =
  | { readonly event: "auth:state"; readonly payload: PersonalAuthState }
  | { readonly event: "localExecution:notice"; readonly payload: LocalExecutionNotice }
  | { readonly event: "localConversations:changed"; readonly payload: { readonly conversationId: string } }
  | { readonly event: "trace:updated"; readonly payload: TraceLoadResult }

/** 客户端抽象传输通道：Web 端由 HTTP+SSE 实现，桌面端或单测也可直接复用。 */
export interface PersonalRpcTransport {
  invoke<M extends PersonalRpcMethod>(
    method: M,
    params: PersonalRpcMethodMap[M]["params"],
  ): Promise<PersonalRpcMethodMap[M]["result"]>
  subscribe(listener: (event: PersonalServerEvent) => void): () => void
}
