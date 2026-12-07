/**
 * 【功能定义】桌面端项目会话读取与本机只读目录宿主窄端口契约（不构成线上服务端接口）。
 * 【协作边界】仅依赖 `@workbench/collaboration-client/types` 与 `@workbench/local-core/contracts`，零 Node/Electron 依赖。
 */
import type {
  CollaborationResult,
  ConversationDetailResponse,
  ConversationHistoryResponse,
  ConversationListResponse,
  ConversationRegisterRequest,
  ConversationStatus,
} from "@workbench/collaboration-client/types"

/** 项目级会话读取与登记端口：身份与凭据由主进程窗口隔离维护，不暴露设备写同步接口。 */
export interface ProjectConversationHost {
  listConversations(
    workspaceId: string,
    projectId: string,
    query?: { ownerId?: string; status?: ConversationStatus },
  ): Promise<CollaborationResult<ConversationListResponse>>
  registerConversation(
    workspaceId: string,
    projectId: string,
    request: ConversationRegisterRequest,
  ): Promise<CollaborationResult<ConversationDetailResponse>>
  getConversation(
    workspaceId: string,
    projectId: string,
    conversationId: string,
  ): Promise<CollaborationResult<ConversationDetailResponse>>
  readHistory(
    workspaceId: string,
    projectId: string,
    conversationId: string,
    afterSequence: number,
    limit?: number,
  ): Promise<CollaborationResult<ConversationHistoryResponse>>
  stopSharing(
    workspaceId: string,
    projectId: string,
    conversationId: string,
  ): Promise<CollaborationResult<ConversationDetailResponse>>
}

export type { LocalDirectoryBinding, LocalDirectoryHost } from "@workbench/local-core/contracts"
