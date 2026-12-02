/** 共享附件的受限桌面端口；页面只持选择标识，真实路径、不可变副本和网络凭据留在主进程。 */
import type {
  AttachmentContentType, AttachmentDetail, AttachmentListQuery, AttachmentListResponse, CollaborationResult,
} from "@workbench/collaboration-client/types"

export type AttachmentChoice = { selectionId: string; name: string; contentType: AttachmentContentType; sizeBytes: number }
export type AttachmentPreview = { kind: "text"; text: string; truncated: boolean }
  | { kind: "image"; bytes: Uint8Array; contentType: string }
  | { kind: "download_only" }
export type AttachmentTransferNotice = {
  operationId: string; transferredBytes: number; totalBytes: number
  phase: "uploading" | "confirming" | "ready" | "failed" | "cancelled"; message: string
}
export interface AttachmentHost {
  chooseFiles(workspaceId: string, projectId: string, sourceConversationId: string | null): Promise<CollaborationResult<AttachmentChoice[]>>
  upload(workspaceId: string, projectId: string, selectionId: string, operationId: string): Promise<CollaborationResult<AttachmentDetail>>
  cancel(operationId: string): Promise<void>
  list(workspaceId: string, projectId: string, query: AttachmentListQuery): Promise<CollaborationResult<AttachmentListResponse>>
  read(workspaceId: string, projectId: string, attachmentId: string): Promise<CollaborationResult<AttachmentDetail>>
  preview(workspaceId: string, projectId: string, attachmentId: string): Promise<CollaborationResult<AttachmentPreview>>
  save(workspaceId: string, projectId: string, attachmentId: string): Promise<CollaborationResult<{ saved: boolean }>>
  remove(workspaceId: string, projectId: string, attachmentId: string): Promise<CollaborationResult<null>>
  onNotice(listener: (notice: AttachmentTransferNotice) => void): () => void
}

export const attachmentChannels = {
  choose: "workbench:attachments:choose", upload: "workbench:attachments:upload", cancel: "workbench:attachments:cancel",
  list: "workbench:attachments:list", read: "workbench:attachments:read", preview: "workbench:attachments:preview",
  save: "workbench:attachments:save", remove: "workbench:attachments:remove", notice: "workbench:attachments:notice",
} as const
