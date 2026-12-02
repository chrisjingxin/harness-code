/**
 * 共享消息的单一正式投影：原始用户文字 → 允许共享的字段 → 线上 payload。
 * 由待传入账与最终 sync transport 共同调用，覆盖定稿、发布重放和磁盘重试。
 * 不读取桌面本机材料，不接收扩展 prompt；Agent 正常回复仍按原文共享，不作自动脱敏承诺。
 */
import type { SyncMessage } from "./types/organization.js"

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const cloudReference = (id: unknown): id is string => typeof id === "string"
  && (uuid.test(id) || /^knowledge:[0-9a-f-]{36}:[0-9a-f-]{36}$/.test(id)
    && id.split(":").slice(1).every(part => uuid.test(part)))
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

/** 只允许线上本来就能读取的材料 ID；local 和未知形状都不会离开本机。 */
export function projectSharedMessage<T extends Pick<SyncMessage, "type" | "payload">>(message: T): T {
  if (message.type !== "user" && message.type !== "assistant") return message
  const parsed: unknown = JSON.parse(message.payload)
  if (!record(parsed) || typeof parsed.text !== "string") throw new Error("共享消息缺少原始文字，未生成上传载荷。")
  const payload: Record<string, unknown> = { text: parsed.text }
  if (message.type === "user") {
    if (Array.isArray(parsed.referenceIds)) {
      const ids = [...new Set(parsed.referenceIds.filter(cloudReference))]
      if (ids.length) payload.referenceIds = ids
    }
    if (Array.isArray(parsed.attachments)) {
      const attachments = parsed.attachments.flatMap((item: unknown) => {
        if (!record(item) || typeof item.label !== "string" || (item.kind !== "file" && item.kind !== "directory")) return []
        return [{ label: item.label, kind: item.kind, ...(typeof item.path === "string" ? { path: item.path } : {}) }]
      })
      if (attachments.length) payload.attachments = attachments
    }
  }
  return { ...message, payload: JSON.stringify(payload) }
}
