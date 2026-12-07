import { resolveConversationTitle } from "@workbench/workbench-ui/session"
import { formatShortTime } from "@workbench/workbench-ui/common"
/**
 * 会话领域纯模型：归类判定、同步五态推导、左栏条目投影与历史消息防御解码。
 *
 * 【功能定义】
 * 把服务端的 ConversationSummary / HistoryMessage 与本地缓存水位组合成可供左栏和中央页展示的
 * 确定性数据结构，不持有网络、React 状态或磁盘读写。
 */
import {
  parseFixedReference,
  type DraftImage,
} from "../../../shared/index.js"
import type { ConversationMessageAttachment, ConversationTimelineEntry } from "@workbench/workbench-ui/conversation"
import type { NavigationSessionEntry } from "../project-navigation/project-navigation.js"
import type {
  ProjectConversationSummary,
  ProjectHistoryMessage,
  SessionKind,
  SessionSyncState,
  SessionSyncStatus,
} from "./contracts.js"

/** 默认空的远端同步状态。 */
export function emptySyncState(): SessionSyncState {
  return { localSyncedSequence: 0, lastSyncedAtMs: null, syncing: false, syncError: null, messages: [] }
}

/**
 * 按人判定会话归属（基于人共享会话）：
 * ownerUserId 与当前登录用户一致即视为本人可执行会话 ("local")；其余成员会话为只读 ("remote_other")。
 */
export function classifyConversation(
  conversation: Pick<ProjectConversationSummary, "ownerUserId">,
  currentUserId: string,
): SessionKind {
  return conversation.ownerUserId === currentUserId ? "local" : "remote_other"
}

/** 根据云端水位、本地缓存水位与最近操作状态推导当前同步五态。 */
export function deriveSyncStatus(input: {
  readonly kind: SessionKind
  readonly remoteSyncedSequence: number
  readonly localSyncedSequence: number
  readonly syncing: boolean
  readonly syncError: string | null
}): SessionSyncStatus {
  if (input.kind === "local") return "synced"
  if (input.syncing) return "syncing"
  if (input.syncError) return "sync_failed"
  if (input.localSyncedSequence <= 0) return "unsynced"
  if (input.remoteSyncedSequence > input.localSyncedSequence) return "has_update"
  return "synced"
}

/** 为左栏 ProjectNavigation 生成规范的状态徽标。 */
export function buildSessionBadge(input: {
  readonly kind: SessionKind
  readonly syncStatus: SessionSyncStatus
  readonly remoteSyncedSequence: number
  readonly shareMode?: ProjectConversationSummary["shareMode"]
  readonly shareStatus?: ProjectConversationSummary["shareStatus"]
}): NavigationSessionEntry["badge"] {
  const { kind, syncStatus, remoteSyncedSequence, shareMode, shareStatus } = input
  if (kind === "local") {
    if (shareStatus === "stopped") return { text: "已停止同步", tone: "warning" }
    if (shareMode === "summary_only") return { text: "仅共享摘要", tone: "neutral" }
    return { text: "本机", tone: "neutral" }
  }
  if (shareMode === "summary_only") {
    return shareStatus === "stopped"
      ? { text: "已停止同步", tone: "warning" }
      : { text: "仅共享摘要", tone: "neutral" }
  }
  if (shareStatus === "stopped" && syncStatus !== "syncing" && syncStatus !== "has_update") {
    return { text: "已停止同步", tone: "warning" }
  }
  if (kind === "remote_self") {
    switch (syncStatus) {
      case "syncing": return { text: "同步中", tone: "accent" }
      case "sync_failed": return { text: "同步失败", tone: "danger" }
      case "has_update": return { text: "有更新", tone: "warning" }
      case "unsynced": return remoteSyncedSequence > 0 ? { text: "未同步", tone: "accent" } : undefined
      case "synced": return undefined
    }
  }
  switch (syncStatus) {
    case "syncing": return { text: "同步中", tone: "accent" }
    case "sync_failed": return { text: "同步失败", tone: "danger" }
    case "has_update": return { text: "有更新", tone: "warning" }
    case "unsynced": return remoteSyncedSequence > 0 ? { text: "未同步", tone: "accent" } : { text: "仅简报", tone: "neutral" }
    case "synced": return { text: "已同步", tone: "neutral" }
  }
}

/** 将项目内会话列表投影为 HC-217 左栏所需的 NavigationSessionEntry 集合。 */
export function toNavigationSessionEntries(
  conversations: readonly ProjectConversationSummary[],
  currentUserId: string,
  syncStates: Readonly<Record<string, SessionSyncState>>,
  nowMs = Date.now(),
): NavigationSessionEntry[] {
  return conversations.map(item => {
    const kind = classifyConversation(item, currentUserId)
    const state = syncStates[item.conversationId] ?? emptySyncState()
    const syncStatus = deriveSyncStatus({
      kind,
      remoteSyncedSequence: item.syncedSequence,
      localSyncedSequence: state.localSyncedSequence,
      syncing: state.syncing,
      syncError: state.syncError,
    })
    return {
      conversationId: item.conversationId,
      ownerUserId: item.ownerUserId,
      title: item.title || "未命名会话",
      timeLabel: formatShortTime(item.updatedAt, nowMs),
      remoteSelf: kind === "remote_self" || undefined,
      badge: buildSessionBadge({
        kind,
        syncStatus,
        remoteSyncedSequence: item.syncedSequence,
        shareMode: item.shareMode,
        shareStatus: item.shareStatus,
      }),
    }
  })
}

/**
 * 增量合并服务端拉取的新消息：
 * 1. 验证输入消息的 sequence 为正安全整数且严格单调递增；
 * 2. 过滤掉已小于等于本地缓存水位的重复消息；
 * 3. 返回合并后的有序历史与推进后的水位。
 */
export function mergeIncrementalHistory(
  existingMessages: readonly ProjectHistoryMessage[],
  existingSequence: number,
  incomingMessages: readonly ProjectHistoryMessage[],
  reportedSyncedSequence: number,
): { readonly messages: ProjectHistoryMessage[]; readonly syncedSequence: number } {
  const maxExisting = existingMessages.reduce((max, item) => Math.max(max, item.sequence), existingSequence)
  let previousSequence = maxExisting
  const appended: ProjectHistoryMessage[] = []
  for (const item of incomingMessages) {
    if (!Number.isSafeInteger(item.sequence) || item.sequence < 1) {
      throw new Error("HISTORY_SEQUENCE_INVALID")
    }
    if (item.sequence <= maxExisting) continue
    if (item.sequence <= previousSequence) {
      throw new Error("HISTORY_SEQUENCE_INVALID")
    }
    previousSequence = item.sequence
    appended.push(item)
  }
  const merged = appended.length ? [...existingMessages, ...appended] : [...existingMessages]
  const highestMessage = merged.at(-1)?.sequence ?? 0
  const nextSequence = Math.max(existingSequence, highestMessage, reportedSyncedSequence)
  return { messages: merged, syncedSequence: nextSequence }
}

/**
 * 在写入 PersonalStore 前裁剪过大的历史正文缓存，防止超出 1MB 限制导致滚动位置与草稿丢存。
 */
export function boundCachedMessages(
  messages: readonly ProjectHistoryMessage[],
  maxBytes = 750_000,
): { readonly messages: ProjectHistoryMessage[]; readonly truncated: boolean } {
  const serialized = JSON.stringify(messages)
  if (serialized.length * 2 <= maxBytes) return { messages: [...messages], truncated: false }
  const kept: ProjectHistoryMessage[] = []
  let estimatedBytes = 2
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index]
    const itemBytes = JSON.stringify(item).length * 2 + 1
    if (estimatedBytes + itemBytes > maxBytes && kept.length > 0) {
      return { messages: kept, truncated: true }
    }
    kept.unshift(item)
    estimatedBytes += itemBytes
  }
  return { messages: kept, truncated: kept.length < messages.length }
}

/**
 * 将后端定稿消息（user / assistant / tool_summary / status）防御性解码为公共对话时间线条目。
 * tool_summary 按 D2 规范仅展示摘要字段；遇到非法 JSON 时降级为纯文本展示而不抛出崩溃。
 */
export function decodeHistoryToTimelineEntries(
  messages: readonly ProjectHistoryMessage[],
  owner: { readonly userId: string; readonly displayName: string },
  sentImages?: Readonly<Record<string, readonly DraftImage[]>>,
): ConversationTimelineEntry[] {
  return messages.map(message => {
    const parsed = parsePayloadObject(message.payload)
    const id = `seq-${message.sequence}`
    if (message.type === "user") {
      const ids = parsed?.referenceIds
      const referenceIds = Array.isArray(ids) ? ids.filter((id): id is string => parseFixedReference(id) !== null) : []
      const images = sentImages?.[String(message.sequence)]
      const rawAttachments = parsed?.attachments
      const attachments: ConversationMessageAttachment[] = Array.isArray(rawAttachments)
        ? rawAttachments.flatMap(item => {
            if (!item || typeof item !== "object" || Array.isArray(item)) return []
            const record = item as Record<string, unknown>
            if (typeof record.label !== "string" || record.label.length === 0) return []
            if (record.kind !== "file" && record.kind !== "directory") return []
            return [{
              label: record.label,
              kind: record.kind,
              ...(typeof record.path === "string" && record.path.length > 0 ? { path: record.path } : {}),
            }]
          })
        : []
      const rawText = typeof parsed?.text === "string" ? parsed.text : null
      const text = rawText !== null && (rawText.length > 0 || attachments.length > 0 || referenceIds.length > 0 || (images?.length ?? 0) > 0)
        ? rawText
        : pickString(parsed, ["text", "content", "message"]) ?? message.payload
      return {
        kind: "message",
        id,
        role: "user",
        author: { id: owner.userId, displayName: owner.displayName },
        createdAtMs: message.occurredAtMs,
        text,
        ...(referenceIds.length ? { referenceIds } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(images?.length ? { images } : {}),
      }
    }
    if (message.type === "assistant") {
      return {
        kind: "message",
        id,
        role: "assistant",
        createdAtMs: message.occurredAtMs,
        text: pickString(parsed, ["text", "content", "message"]) ?? message.payload,
      }
    }
    if (message.type === "tool_summary") {
      const label = pickString(parsed, ["label", "toolName", "name"]) ?? "工具摘要"
      const summary = pickString(parsed, ["summary", "detail", "text"]) ?? message.payload
      const rawStatus = pickString(parsed, ["status"])
      const status = rawStatus === "failed" ? "failed" : rawStatus === "running" ? "running" : "completed"
      const rawTone = pickString(parsed, ["tone"])
      const tone = rawTone === "read" || rawTone === "write" ? rawTone : "neutral"
      return {
        kind: "tool",
        id,
        label,
        ...(pickString(parsed, ["name", "toolName"]) ? { originalName: pickString(parsed, ["name", "toolName"])! } : {}),
        ...(summary ? { summary } : {}),
        status,
        tone,
        detail: {
          ...(summary ? { outputText: summary } : {}),
          copyText: summary || message.payload,
        },
      }
    }
    const statusText = pickString(parsed, ["text", "message", "status"]) ?? message.payload
    return {
      kind: "message",
      id,
      role: "assistant",
      createdAtMs: message.occurredAtMs,
      text: statusText ? `状态更新：${statusText}` : "状态已更新",
    }
  })
}


/** 摘要列表是左栏、顶栏、搜索和会话选择器共用的展示来源。 */
export function applyConversationTitleOverrides(
  conversations: readonly ProjectConversationSummary[],
  scope: { readonly accountId: string; readonly projectId: string } | null,
  localTitles: (conversationId: string) => { sessionTitle?: string; customTitle?: string } | undefined,
): readonly ProjectConversationSummary[] {
  if (!scope || conversations.length === 0) return conversations
  let changed = false
  const next = conversations.map(item => {
    const local = item.projectId === scope.projectId && item.ownerUserId === scope.accountId
      ? localTitles(item.conversationId)
      : undefined
    const title = resolveConversationTitle(item.title, local?.sessionTitle, local?.customTitle)
    if (title === item.title) return item
    changed = true
    return { ...item, title }
  })
  return changed ? next : conversations
}

function parsePayloadObject(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw)
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

function pickString(record: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!record) return null
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string" && value.length > 0) return value
  }
  return null
}
