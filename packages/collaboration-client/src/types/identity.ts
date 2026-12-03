import type { AssetScanReport } from "./team-assets.js"
import type { WorkspaceRole, WorkspaceAccess, WorkspaceMemberAddRequest, WorkspaceRoleChangeRequest, WorkspaceMemberChangeResponse, WorkspaceRemovalPreview, WorkspaceMemberRemovalRequest, WorkspaceMemberRemovalResponse } from "./workspace.js"
/**
 * 【功能定义】云端平台身份与统一错误/结果契约类型定义。
 * 【协作边界】纯前端安全纯类型定义，零 Node/Electron 运行时依赖；供协调层 SDK 与桌面/Web UI 共用。
 */
export interface UserSummary {
  id: string
  userNo: string
  userName: string
  photo: string
  orgId: string
  orgNo: string
  orgName: string
  orgPathName: string
}
/** 工作区展示资料；访问权每次由服务端成员关系判断。 */
export interface WorkspaceSummary { id: string; slug: string; name: string; role: WorkspaceRole; memberVersion: number; accessVersion: number }
export interface MemberSummary { user: UserSummary; role: WorkspaceRole; status: "active" | "removed"; enabled: boolean; version: number; joinedAt: string; leftAt: string | null }
export interface CurrentUserResponse { user: UserSummary; workspaces: WorkspaceSummary[] }
export interface DemoUsersResponse { users: UserSummary[] }
export interface WorkspaceListResponse { workspaces: WorkspaceSummary[] }
export interface MembersResponse { workspaceId: string; members: MemberSummary[]; accessVersion: number }
export interface DemoLoginRequest { userNo: string }
/** CSRF 数据仅供宿主传输消费，不作为 CollaborationHost 的返回值。 */
export interface CsrfResponse { headerName: "X-CSRF-TOKEN"; token: string }
export interface MetaResponse { productVersion: string; protocolVersion: 1; loginMode: "demo" }
export interface HealthResponse { status: "UP" | "DOWN" }
export type ServerErrorCode =
  | "INVALID_REQUEST" | "AUTHENTICATION_REQUIRED" | "DEMO_LOGIN_REJECTED" | "CSRF_INVALID" | "REQUEST_SOURCE_REJECTED"
  | "RESOURCE_NOT_FOUND" | "METHOD_NOT_ALLOWED" | "UNSUPPORTED_MEDIA_TYPE" | "ALREADY_AUTHENTICATED" | "PAYLOAD_TOO_LARGE"
  | "PROTOCOL_VERSION_UNSUPPORTED" | "SERVICE_UNAVAILABLE" | "INTERNAL_ERROR" | "REQUEST_ID_CONFLICT" | "CURSOR_AHEAD"
  | "PROJECT_NOT_SHARED" | "TARGET_UNAVAILABLE" | "EXECUTION_STATE_CONFLICT" | "REGISTRATION_CONFLICT"
  | "DEVICE_AUTHENTICATION_REQUIRED" | "DEVICE_ACTION_REJECTED" | "SHARE_VERSION_CONFLICT"
  | "PROJECT_READ_UNAVAILABLE" | "PROJECT_READ_BUSY" | "PROJECT_READ_TIMEOUT" | "PROJECT_SOURCE_UNKNOWN"
  | "PROJECT_REPOSITORY_DENIED" | "PROJECT_IDENTITY_UNBOUND" | "PROJECT_AUTH_UNAVAILABLE"
  | "PROJECT_ROOT_CHANGED" | "PROJECT_BUSY" | "PROJECT_PATH_INVALID" | "PROJECT_FILE_NOT_FOUND"
  | "PROJECT_FILE_DENIED" | "PROJECT_FILE_UNSUPPORTED" | "PROJECT_FILE_CHANGED" | "PROJECT_CURSOR_EXPIRED"
  | "PROJECT_LIMIT_EXCEEDED" | "PROJECT_GIT_UNAVAILABLE" | "PROJECT_GIT_ROOT_REQUIRED" | "PROJECT_GIT_STALE"
  | "PROJECT_READ_FAILED" | "WORKSPACE_MEMBER_REQUIRED" | "PROJECT_OWNER_REQUIRED" | "DEVICE_FORBIDDEN"
  | "CONVERSATION_FORBIDDEN" | "CONVERSATION_CONFLICT" | "CONVERSATION_SHARING_STOPPED" | "REPOSITORY_CONFLICT" | "VERSION_CONFLICT" | "PROJECT_ARCHIVED" | "REPOSITORY_ARCHIVED"
  | "OWNER_CANNOT_LEAVE" | "SEQUENCE_CONFLICT" | "SNAPSHOT_EMPTY" | "SNAPSHOT_TOO_LARGE"
  | "TASK_STATE_CONFLICT" | "TASK_ROLE_REQUIRED" | "TASK_CONVERSATION_CONFLICT"
  | "ATTACHMENT_TOO_LARGE" | "ATTACHMENT_TYPE_UNSUPPORTED" | "ATTACHMENT_CONTENT_MISMATCH"
  | "ATTACHMENT_UPLOAD_EXPIRED" | "ATTACHMENT_NOT_READY" | "ATTACHMENT_REFERENCED" | "ATTACHMENT_QUOTA_EXCEEDED"
  | "TASK_DELIVERY_REQUIRED" | "TASK_SYNC_PENDING" | "ATTACHMENT_STORAGE_UNAVAILABLE"
  | "WORKSPACE_ADMIN_REQUIRED" | "LAST_WORKSPACE_ADMIN" | "HANDOFF_PREVIEW_STALE" | "HANDOFF_INCOMPLETE" | "PROJECT_SUCCESSOR_CONFIRMATION_REQUIRED" | "WORKSPACE_MEMBER_LIMIT"
  | "ASSET_SCAN_BLOCKED" | "ASSET_BASE_CHANGED" | "ASSET_WITHDRAWN" | "ASSET_RULESET_UNSUPPORTED" | "ASSET_LOCAL_CONFIGURATION_REQUIRED" | "ASSET_KEY_EXISTS"
  | "KNOWLEDGE_ARCHIVED"
  | "PROPOSAL_STATE_CONFLICT" | "KNOWLEDGE_BASE_CHANGED" | "KNOWLEDGE_KEY_EXISTS" | "IDEMPOTENCY_CONFLICT" | "RULE_BODY_TOO_LARGE" | "KNOWLEDGE_METADATA_REQUIRED" | "REVIEW_REASON_REQUIRED" | "PROPOSER_MEMBERSHIP_CHANGED" | "REPOSITORY_UNAVAILABLE"
/** 安全错误不包含响应头、Cookie、数据库诊断或原生 Error 对象。 */
export interface CollaborationError { code: ServerErrorCode | "NETWORK_UNAVAILABLE" | "TLS_ERROR" | "INVALID_SERVER_RESPONSE"; message: string; requestId: string; retryable: boolean; expectedSequence?: number; scanReport?: AssetScanReport }
/** 统一响应包络：所有 HTTP 接口报文最外层结构；成功 returnCode=SUC0000。 */
export interface BeeResponseEntity<T> { returnCode: string; errorMsg: string; body: T }
/** 失败包络 body 的错误明细；文案由顶层 errorMsg 承载。 */
export interface ErrorDetail { code: ServerErrorCode; requestId: string; retryable: boolean; expectedSequence?: number; scanReport?: AssetScanReport }
/** 失败响应包络：returnCode 为 CLB 分段平台码。 */
export interface ErrorEnvelope { returnCode: string; errorMsg: string; body: ErrorDetail }
export type CollaborationResult<T> = { ok: true; value: T } | { ok: false; error: CollaborationError }
/** 连接故障保留上次身份提示，不能据此继续发送业务请求。 */
export type IdentityState = { status: "signedOut"; reason?: "expired" } | { status: "loading" } | { status: "signedIn"; user: UserSummary; workspaces: WorkspaceSummary[] } | { status: "connectionError"; lastKnownUser: UserSummary | null; error: CollaborationError }
/** 具名身份接口；监听必须解绑，账号切换先退出再登录，不接受任意网络参数。 */
export interface CollaborationHost {
  getState(): Promise<CollaborationResult<IdentityState>>
  refreshIdentity(): Promise<CollaborationResult<CurrentUserResponse>>
  getWorkspaceAccess(workspaceId: string): Promise<CollaborationResult<WorkspaceAccess>>
  addWorkspaceMember(workspaceId: string, request: WorkspaceMemberAddRequest): Promise<CollaborationResult<WorkspaceMemberChangeResponse>>
  changeWorkspaceRole(workspaceId: string, userId: string, request: WorkspaceRoleChangeRequest): Promise<CollaborationResult<WorkspaceMemberChangeResponse>>
  previewWorkspaceRemoval(workspaceId: string, userId: string, afterId?: string | null, previewVersion?: string): Promise<CollaborationResult<WorkspaceRemovalPreview>>
  removeWorkspaceMember(workspaceId: string, userId: string, request: WorkspaceMemberRemovalRequest): Promise<CollaborationResult<WorkspaceMemberRemovalResponse>>
  listDemoUsers(): Promise<CollaborationResult<DemoUsersResponse>>
  signIn(userNo: string): Promise<CollaborationResult<CurrentUserResponse>>
  signOut(): Promise<CollaborationResult<null>>
  listMembers(workspaceId: string): Promise<CollaborationResult<MembersResponse>>
  onStateChanged(listener: (state: IdentityState) => void): () => void
}
/** 仅为后续业务组合的消息头；没有可直接受理的任意 payload 入口。 */
export interface PlatformMessageHeader { protocolVersion: 1; messageId: string; type: string; occurredAt: string }
