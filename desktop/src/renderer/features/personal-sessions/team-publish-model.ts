/**
 * 桌面端个人会话发布到团队 Project 的领域纯函数：
 * 个人侧基础纯函数（`partitionPersonalRecords`、`localTurnsToTimelineEntries` 等）直接由 `@workbench/workbench-ui/personal` 提供；
 * 本模块仅保留与团队协作项目（`ProjectSummary`、`ProjectHistoryMessage`）耦合的投影与发布检查逻辑。
 */
import type { ProjectSummary } from "@workbench/collaboration-client/types"
import {
  type DraftImage,
  type LocalConversationRecord,
  type LocalConversationTurn,
} from "../../../shared/index.js"
import type { ConversationTimelineEntry } from "@workbench/workbench-ui/conversation"
import {
  localTurnsBeforeLiveTail,
  localTurnsToTimelineEntries,
  makePersonalScopeKey,
  mergeLoadedPersonalRuntime,
  partitionPersonalRecords,
  shouldPersistAgentTitle,
  type PersonalRuntimeState,
} from "@workbench/workbench-ui/personal"
import type { ProjectConversationSummary, ProjectHistoryMessage } from "../session/contracts.js"
import { decodeHistoryToTimelineEntries } from "../session/session-model.js"

/** 与服务端及待传账本一致的单条共享消息 UTF-8 字节上限（32 KiB）。 */
export const SYNC_MESSAGE_LIMIT_BYTES = 32 * 1024

export {
  localTurnsBeforeLiveTail,
  localTurnsToTimelineEntries,
  makePersonalScopeKey,
  mergeLoadedPersonalRuntime,
  partitionPersonalRecords,
  shouldPersistAgentTitle,
  type PersonalRuntimeState,
}

const textEncoder = new TextEncoder()

export type PublishTargetOption = {
  readonly workspaceId: string
  readonly workspaceName: string
  readonly project: ProjectSummary
}

export type PublishHistoryInspection = {
  readonly completedTurns: readonly { readonly turnIndex: number; readonly displayIndex: number; readonly turn: LocalConversationTurn; readonly oversized: boolean }[]
  readonly oversizedDisplayIndices: readonly number[]
}

function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).length
}

/** 本人 Project 合并本机终态与已同步正文；云端消息一条不删，其他成员不走此入口。 */
export function projectLocalConversationHistory(
  messages: readonly ProjectHistoryMessage[],
  turns: readonly LocalConversationTurn[],
  owner: { readonly userId: string; readonly displayName: string },
  liveEntries: readonly ConversationTimelineEntry[] = [],
  sentImages?: Readonly<Record<string, readonly DraftImage[]>>,
): readonly ConversationTimelineEntry[] {
  const cloudEntries = decodeHistoryToTimelineEntries(messages, owner, sentImages)
  const textOf = (message: ProjectHistoryMessage) => {
    try { return (JSON.parse(message.payload) as { text?: unknown }).text }
    catch { return undefined }
  }
  const usedStarts = new Set<number>()
  const cloudStarts = turns.map(turn => {
    if (turn.status !== "completed") return -1
    const sharedUserText = turn.images?.length
      ? (turn.userText.trim() ? `${turn.userText}\n\n[附 ${turn.images.length} 张本机图片]` : `[附 ${turn.images.length} 张本机图片]`)
      : turn.userText
    return messages.findIndex((message, start) => {
      if (usedStarts.has(start) || message.type !== "user" || message.occurredAtMs !== turn.acceptedAtMs || textOf(message) !== sharedUserText) return false
      const end = messages.findIndex((candidate, index) => index > start && candidate.type === "assistant")
      const assistant = messages[end]
      if (!assistant || assistant.occurredAtMs !== turn.completedAtMs || textOf(assistant) !== turn.reply) return false
      usedStarts.add(start)
      return true
    })
  })
  const visibleCount = localTurnsBeforeLiveTail(turns, liveEntries).length
  const additions = new Map<number, LocalConversationTurn[]>()
  let before = messages.length
  for (let index = turns.length - 1; index >= 0; index--) {
    const start = cloudStarts[index]!
    if (start >= 0) { before = start; continue }
    if (index >= visibleCount) continue
    additions.set(before, [turns[index]!, ...(additions.get(before) ?? [])])
  }
  return cloudEntries.flatMap((entry, index) => [
    ...localTurnsToTimelineEntries(additions.get(index) ?? [], owner), entry,
  ]).concat(localTurnsToTimelineEntries(additions.get(messages.length) ?? [], owner))
}

/** 将本机个人会话记录映射为 `LocalSessionPage` 所需的只读摘要外壳。 */
export function localRecordToConversationSummary(
  record: LocalConversationRecord,
  accountId: string,
): ProjectConversationSummary {
  return {
    conversationId: record.conversationId,
    projectId: record.projectId ?? "__personal__",
    ownerUserId: accountId,
    title: record.title || "新会话",
    status: record.status,
    briefText: "",
    briefSource: "rule",
    briefUpdatedAtMs: record.updatedAtMs,
    syncedSequence: record.syncedSequence,
    updatedAt: new Date(record.updatedAtMs).toISOString(),
    shareMode: record.shareMode ?? "full",
    shareStatus: record.shareStatus === "active" ? "active" : "stopped",
    stoppedAt: record.stoppedAtMs !== null ? new Date(record.stoppedAtMs).toISOString() : null,
    repositories: [],
  }
}

/**
 * 解析个人会话「发布到 Project…」时可选的目标 Project 列表：
 * 汇总当前账号所属全部团队下所有活跃 Project，支持任意个人会话直接发布到任意项目。
 */
export function resolvePublishTargets(
  workspacesWithProjects: ReadonlyArray<{
    readonly workspaceId: string
    readonly workspaceName: string
    readonly projects: readonly ProjectSummary[]
  }>,
): readonly PublishTargetOption[] {
  const options: PublishTargetOption[] = []
  for (const ws of workspacesWithProjects) {
    for (const project of ws.projects) {
      if (project.status !== "active") continue
      options.push({
        workspaceId: ws.workspaceId,
        workspaceName: ws.workspaceName,
        project,
      })
    }
  }
  return options
}

function isTurnOversizedForSync(turn: LocalConversationTurn): boolean {
  const userText = turn.images?.length
    ? (turn.userText.trim()
        ? `${turn.userText}\n\n[附 ${turn.images.length} 张本机图片]`
        : `[附 ${turn.images.length} 张本机图片]`)
    : turn.userText
  const userPayload = JSON.stringify({
    text: userText,
    ...(turn.referenceIds?.length ? { referenceIds: turn.referenceIds } : {}),
    ...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
  })
  const assistantPayload = JSON.stringify({ text: turn.reply })
  if (utf8ByteLength(userPayload) > SYNC_MESSAGE_LIMIT_BYTES) return true
  if (utf8ByteLength(assistantPayload) > SYNC_MESSAGE_LIMIT_BYTES) return true
  return (turn.followUps ?? []).some(
    followUp => utf8ByteLength(JSON.stringify({ text: followUp.text })) > SYNC_MESSAGE_LIMIT_BYTES,
  )
}

/**
 * 检查发布时全部已有已完成轮次与超 32 KiB 限制情况，
 * 让弹窗在发布前给出明确预警。
 */
export function inspectPublishHistory(
  turns: readonly LocalConversationTurn[],
): PublishHistoryInspection {
  const completedTurns: {
    readonly turnIndex: number
    readonly displayIndex: number
    readonly turn: LocalConversationTurn
    readonly oversized: boolean
  }[] = []
  let completedNumber = 0
  turns.forEach((turn, idx) => {
    if (turn.status !== "completed") return
    completedNumber += 1
    completedTurns.push({
      turnIndex: idx,
      displayIndex: completedNumber,
      turn,
      oversized: isTurnOversizedForSync(turn),
    })
  })
  return {
    completedTurns,
    oversizedDisplayIndices: completedTurns.filter(item => item.oversized).map(item => item.displayIndex),
  }
}

/** 根据个人会话标题与最近已完成轮次生成发布摘要初始文本。 */
export function buildDefaultPublishBrief(
  record: LocalConversationRecord,
  turns: readonly LocalConversationTurn[],
): string {
  const latestCompleted = [...turns].reverse().find(turn => turn.status === "completed")
  if (!latestCompleted) {
    return `${record.title || "个人会话"}：当前暂无已完成对话轮次。`.slice(0, 240)
  }
  const req = latestCompleted.userText.replace(/\s+/g, " ").trim().slice(0, 90)
  const ans = latestCompleted.reply.replace(/\s+/g, " ").trim().slice(0, 120)
  if (!req && !ans) return (record.title || "个人会话").slice(0, 240)
  return `诉求：${req}\n结果：${ans}`.slice(0, 240)
}
