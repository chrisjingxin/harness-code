/**
 * 从已持久化消息提取真正可见的业务文字。索引只接收 text 或工具摘要白名单，
 * 不递归展开引用、附件路径、隐藏 prompt、图片 ID 或任意 JSON 字段。
 */
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
/** 不可解析/缺正文的消息不进入索引，不把 JSON 串作为替代正文。 */
export function visibleMessageText(type: string, payload: string): string | null {
  let value: unknown
  try { value = JSON.parse(payload) } catch { return null }
  if (!record(value)) return null
  if (type === "user" || type === "assistant") return typeof value.text === "string" ? value.text : null
  if (type === "tool_summary") {
    const text = [value.label, value.name, value.summary].filter((part): part is string => typeof part === "string" && !!part).join("\n")
    return text || null
  }
  return null
}
