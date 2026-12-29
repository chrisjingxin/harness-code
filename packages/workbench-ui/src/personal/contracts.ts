/**
 * 【功能定义】个人工作台 UI 编排层核心契约。
 * 【协作边界】仅依赖 `@workbench/local-core/contracts` 纯类型与同包基础视图原语。
 */
import type { ReactNode } from "react"
import type {
  DraftImage,
  LocalConversationRecord,
  LocalConversationTurn,
  LocalConversationsHost,
  LocalDirectoryHost,
  LocalExecutionAvailability,
  LocalExecutionHost,
  LocalExecutionScope,
  LocalExecutionSessionState,
  LocalExecutionUploadNotice,
  LocalFsBrowserHost,
  LocalResult,
  LocalTraceHost,
  PersonalAuthPort,
  PersonalHost,
  PersonalPlatformHost,
  RuntimeInspectionSnapshot,
} from "@workbench/local-core/contracts"
import type { WorkbenchSessionFeatures } from "../contracts/index.js"
import type { ConversationSendResult, ConversationTimelineEntry } from "../conversation/index.js"
import type { AgentSessionExtensions, AgentSessionPort, AgentSessionSendInput } from "../session/index.js"

/** 本机执行与本地目录端口消费的作用域。 */
export type SessionExecutionScope = {
  readonly namespace: string
  readonly accountId: string
  readonly workspaceId: string | null
  readonly projectId: string | null
}

export type SyncedTurnRange = { readonly firstSequence: number; readonly syncedSequence: number }
export type CloudSyncView = {
  readonly uploadFailures?: ReadonlyMap<string, string>
  readonly syncedTurnRanges?: Readonly<Record<string, SyncedTurnRange>>
}

/** 桌面端口在通用动作上补充宿主作用域与可选云同步扩展视图。 */
export interface LocalSessionExecutionPort extends Omit<AgentSessionPort, "getAvailability" | "send" | "cancel"> {
  getAvailability(conversationId: string): LocalExecutionAvailability
  inspectRuntime?(scope?: LocalExecutionScope | null): Promise<LocalResult<RuntimeInspectionSnapshot>>
  getCloudSync?(conversationId: string): CloudSyncView | undefined
  getExtraDiagnostics?(conversationId: string): readonly string[] | undefined
  send?(input: AgentSessionSendInput & { readonly scope: SessionExecutionScope }): Promise<ConversationSendResult>
  cancel?(scope: SessionExecutionScope, conversationId: string): Promise<void>
}

export interface LocalExecutionHooks {
  readonly applyUploadNotice?: (prev: CloudSyncView, notice: LocalExecutionUploadNotice) => CloudSyncView
  readonly formatExtraDiagnostics?: (state: LocalExecutionSessionState) => readonly string[]
}

export interface PersonalWorkbenchPorts {
  readonly auth: PersonalAuthPort
  readonly localConversations: LocalConversationsHost
  readonly localExecution: LocalExecutionHost
  readonly localDirectory: LocalDirectoryHost
  readonly personal: PersonalHost
  readonly fsBrowser?: LocalFsBrowserHost
  readonly trace?: LocalTraceHost
}

export interface PersonalSessionExtensionsContext {
  readonly record: LocalConversationRecord
  readonly visible: boolean
  readonly available: boolean
  readonly entries: readonly ConversationTimelineEntry[]
  readonly execution: LocalSessionExecutionPort
}

export interface PersonalWorkbenchExtensions {
  readonly sessionExtensions?: (ctx: PersonalSessionExtensionsContext) => AgentSessionExtensions
  readonly onPublishConversation?: (conversationId: string) => void
  readonly onStopSharingConversation?: (conversationId: string) => void
}

export type PrePublishGuardHook = (input: {
  readonly record: LocalConversationRecord
  readonly turns: readonly LocalConversationTurn[]
  readonly targetWorkspaceId: string
  readonly targetProjectId: string
  readonly shareMode: "full"
}) => Promise<{ readonly allowed: true } | { readonly allowed: false; readonly reason: string }>

export type PublishConversationSubmitPayload = {
  readonly workspaceId: string
  readonly projectId: string
  readonly projectName: string
  readonly shareMode: "full"
  readonly initialBrief: string
  readonly historyFromTurnIndex: number
}

export interface TeamPublishingPort {
  registerConversation(
    workspaceId: string,
    projectId: string,
    request: {
      conversationId?: string
      title?: string
      shareMode?: "full" | "summary_only"
      initialBrief?: { status: LocalConversationRecord["status"]; briefText: string; briefSource: "rule" }
      requestId: string
    },
  ): Promise<
    | { readonly ok: true; readonly value: { readonly conversation: { readonly syncedSequence: number } } }
    | { readonly ok: false; readonly error: { readonly message: string } }
  >
  stopSharing(
    workspaceId: string,
    projectId: string,
    conversationId: string,
  ): Promise<
    | {
        readonly ok: true
        readonly value: {
          readonly conversation: {
            readonly title: string
            readonly shareMode: "full" | "summary_only"
            readonly syncedSequence: number
            readonly stoppedAt: string | null
          }
        }
      }
    | { readonly ok: false; readonly error: { readonly message: string } }
  >
}

export type PersonalSentImagePersister = (
  scope: { readonly accountId: string; readonly conversationId: string },
  userSequence: number,
  images: readonly DraftImage[],
) => void

export type { LocalTraceHost, PersonalPlatformHost, WorkbenchSessionFeatures }
