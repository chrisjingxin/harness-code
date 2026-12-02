/**
 * 现有事实的纯投影：本人落盘会话 / 已授权键读取的缓存 / 两份明确 MD → 来源整份条目。
 * 不枚举磁盘猜业务键、不请求 history、不展开引用或工具长输出。权限/文件安全读取在调用方完成。
 */
import { createHash } from "node:crypto"
import type { LocalConversationDetail } from "../../shared/local-conversations-host.js"
import type { ConversationSyncCache } from "../../shared/personal.js"
import type { IndexDocument, IndexLocator, IndexReplacement } from "./index-model.js"
import { visibleMessageText } from "./visible-text.js"

export const sourceRevision = (value: string): string => createHash("sha256").update(value).digest("hex")

/** 本人历史不依赖团队阅读权；只索引已终态保存的各条可见文字。 */
export function projectLocalConversation(detail: LocalConversationDetail): IndexReplacement {
  const { record, turns } = detail
  const sourceId = `local:${record.conversationId}`, revision = sourceRevision(JSON.stringify(detail))
  const documents: IndexDocument[] = []
  const add = (text: string, locator: IndexLocator, suffix: string, updatedAtMs: number) => {
    if (!text.trim()) return
    documents.push({ key: `${sourceId}:${suffix}`, sourceId, kind: "local_message", workspaceId: record.workspaceId,
      projectId: record.projectId, conversationId: record.conversationId, title: record.title, text, revision,
      updatedAtMs, historyTrimmed: !!detail.historyTrimmed, locator })
  }
  add(record.title, { kind: "local_message", conversationId: record.conversationId, turnId: null, field: "title", itemIndex: null,
    sourceRevision: revision }, "title", record.updatedAtMs)
  for (const turn of turns) {
    const base = { kind: "local_message" as const, conversationId: record.conversationId, turnId: turn.turnId, sourceRevision: revision }
    add(turn.userText, { ...base, field: "user", itemIndex: null }, `${turn.turnId}:user`, turn.acceptedAtMs)
    add(turn.reply, { ...base, field: "assistant", itemIndex: null }, `${turn.turnId}:assistant`, turn.completedAtMs)
    turn.followUps?.forEach((part, index) => add(part.text, { ...base, field: "followup", itemIndex: index }, `${turn.turnId}:followup:${index}`, part.occurredAtMs))
    turn.tools?.forEach((tool, index) => add([tool.label, tool.name, tool.summary].filter(Boolean).join("\n"),
      { ...base, field: "tool", itemIndex: index }, `${turn.turnId}:tool:${index}`, tool.occurredAtMs))
  }
  return { sourceId, revision, documents }
}

/** 只有主进程从现有元数据恢复并读到的缓存才可投影；返回结果仍须本次服务端授权。 */
export function projectCachedConversation(scope: { workspaceId: string; projectId: string; conversationId: string; title: string },
  cache: ConversationSyncCache): IndexReplacement {
  const sourceId = `cached:${scope.workspaceId}:${scope.projectId}:${scope.conversationId}`, revision = sourceRevision(JSON.stringify(cache))
  const documents = cache.messages.flatMap((message): IndexDocument[] => {
    const text = visibleMessageText(message.type, message.payload)
    if (!text?.trim()) return []
    return [{ key: `${sourceId}:${message.sequence}`, sourceId, revision, kind: "cached_message", workspaceId: scope.workspaceId,
      projectId: scope.projectId, conversationId: scope.conversationId, title: scope.title, text, updatedAtMs: message.occurredAtMs,
      historyTrimmed: !!cache.cacheTruncated, locator: { kind: "cached_message", workspaceId: scope.workspaceId,
        projectId: scope.projectId, conversationId: scope.conversationId, sequence: message.sequence, sourceRevision: revision } }]
  })
  return { sourceId, revision, documents }
}

/** 已安全只读的明确文件按空行分段；完整文件哈希用于重读固定材料时拒绝旧偏移。 */
export function projectMemory(scope: { workspaceId: string; document: "team" | "personal"; updatedAtMs: number }, text: string): IndexReplacement {
  const sourceId = `memory:${scope.workspaceId}:${scope.document}`, revision = sourceRevision(text)
  const documents = text.split(/(?:\r?\n)[\t ]*(?:\r?\n)/u).flatMap((paragraph, index): IndexDocument[] => paragraph.trim() ? [{
    key: `${sourceId}:${index}`, sourceId, revision, kind: "local_memory", workspaceId: scope.workspaceId, projectId: null,
    conversationId: null, title: scope.document === "team" ? "团队记忆" : "个人记忆", text: paragraph,
    updatedAtMs: scope.updatedAtMs, historyTrimmed: false,
    locator: { kind: "local_memory", workspaceId: scope.workspaceId, document: scope.document, paragraph: index, sourceRevision: revision },
  }] : [])
  return { sourceId, revision, documents }
}
