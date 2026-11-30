/** 共享附件IPC只接受标识和分页参数；原生选择/保存对话框由主进程打开，页面不能指定路径。 */
import type { BrowserWindow } from "electron"
import type { AttachmentListQuery } from "@workbench/collaboration-client/types"
import { attachmentChannels as channels } from "../../shared/attachments-host.js"
import { createCollaborationIpcRegistrar, formatIpcError, isNullableUuid, isPlainObject, isUuid } from "../ipc-guard.js"
import type { AttachmentsService } from "./service.js"

function query(value: unknown): value is AttachmentListQuery {
  return isPlainObject(value) && Object.keys(value).every(k => ["afterId", "limit", "sourceConversationId"].includes(k))
    && (value.afterId === undefined || isUuid(value.afterId))
    && (value.sourceConversationId === undefined || isUuid(value.sourceConversationId))
    && (value.limit === undefined || (typeof value.limit === "number" && Number.isInteger(value.limit) && value.limit >= 1 && value.limit <= 100))
}

export function bindAttachmentsIpc(window: BrowserWindow, trustedUrl: string, service: AttachmentsService): () => void {
  const ipc = createCollaborationIpcRegistrar({ window, trustedUrl, messages: {
    sourceRejected: "不允许的附件请求来源。", invalidRequest: "附件参数无效。", internalError: "附件操作暂时无法完成。",
  } })
  const invalid = () => formatIpcError("INVALID_REQUEST", "附件参数无效。")
  ipc.handle(channels.choose, 3, (w, p, s) => isUuid(w) && isUuid(p) && isNullableUuid(s) ? service.chooseFiles(w, p, s) : invalid())
  ipc.handle(channels.upload, 4, (w, p, s, op) => isUuid(w) && isUuid(p) && isUuid(s) && isUuid(op) ? service.upload(w, p, s, op) : invalid())
  ipc.handle(channels.cancel, 1, async op => { if (isUuid(op)) await service.cancel(op); return { ok: true, value: null } })
  ipc.handle(channels.list, 3, (w, p, q) => isUuid(w) && isUuid(p) && query(q) ? service.list(w, p, q) : invalid())
  for (const [channel, action] of [[channels.read, "read"], [channels.preview, "preview"], [channels.save, "save"], [channels.remove, "remove"]] as const) {
    ipc.handle(channel, 3, (w, p, id) => isUuid(w) && isUuid(p) && isUuid(id) ? service[action](w, p, id) : invalid())
  }
  return () => { ipc.dispose(); void service.dispose() }
}
