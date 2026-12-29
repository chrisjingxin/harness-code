/**
 * 个人优先会话纯模型：个人/已发布分区、本机轮次投影、范围键与运行时合并。
 */
import {
  MAX_DRAFT_ANNOTATIONS,
  MAX_DRAFT_IMAGES,
  type LocalConversationRecord,
  type LocalConversationTurn,
  type DraftImage,
} from "@workbench/local-core/contracts"
import type { ConversationTimelineEntry, ConversationViewState } from "../conversation/index.js"
import { partitionSessions } from "../sidebar/index.js"

/** 拆分个人栏位待展示会话与已发布协作会话。 */
export function partitionPersonalRecords(
  records: readonly LocalConversationRecord[],
): {
  readonly pinned: readonly LocalConversationRecord[]
  readonly personal: readonly LocalConversationRecord[]
  readonly archived: readonly LocalConversationRecord[]
  readonly publishedCount: number
} {
  const local = records.filter(record => record.shareStatus !== "active")
  const { pinned, sessions, archived } = partitionSessions(local)
  return { pinned, personal: sessions, archived, publishedCount: records.length - local.length }
}

/** 将本机独立存储 `LocalConversationTurn[]` 投影为通用对话时间线条目。 */
export function localTurnsToTimelineEntries(
  turns: readonly LocalConversationTurn[],
  owner: { readonly userId: string; readonly displayName: string },
): readonly ConversationTimelineEntry[] {
  const entries: ConversationTimelineEntry[] = []
  for (const turn of turns) {
    const baseId = `local-turn:${turn.turnId}`
    entries.push({
      kind: "message",
      id: `${baseId}:user`,
      role: "user",
      author: { id: owner.userId, displayName: owner.displayName },
      text: turn.userText,
      createdAtMs: turn.acceptedAtMs,
      ...(turn.referenceIds?.length ? { referenceIds: turn.referenceIds } : {}),
      ...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
      ...(turn.images?.length ? { images: turn.images } : {}),
    })
    for (const [idx, followUp] of (turn.followUps ?? []).entries()) {
      entries.push({
        kind: "message",
        id: `${baseId}:followup:${idx}`,
        role: "user",
        author: { id: owner.userId, displayName: owner.displayName },
        text: followUp.text,
        createdAtMs: followUp.occurredAtMs,
      })
    }
    for (const [idx, tool] of (turn.tools ?? []).entries()) {
      entries.push({
        kind: "tool",
        id: `${baseId}:tool:${idx}`,
        label: tool.label,
        ...(tool.name ? { originalName: tool.name } : {}),
        ...(tool.summary ? { summary: tool.summary } : {}),
        status: tool.status,
        tone: tool.tone,
        ...(tool.summary
          ? {
              detail: {
                outputText: tool.summary,
                copyText: tool.summary,
              },
            }
          : {}),
      })
    }
    const terminalNotice = turn.status === "cancelled" ? "本轮已停止。"
      : turn.status === "failed" ? turn.failure || "本轮未能生成回复。" : undefined
    const assistantText = [turn.reply, terminalNotice].filter(Boolean).join("\n\n") || "本轮未能生成回复。"
    entries.push({
      kind: "message",
      id: `${baseId}:assistant`,
      role: "assistant",
      text: assistantText,
      createdAtMs: turn.completedAtMs,
      ...(turn.status === "completed" && turn.runSummary ? { runSummary: turn.runSummary } : {}),
    })
  }
  return entries
}

/** 只省略已由实时视图完整呈现的连续尾段，重开后仍从本机历史恢复。 */
export function localTurnsBeforeLiveTail(
  turns: readonly LocalConversationTurn[],
  liveEntries: readonly ConversationTimelineEntry[] = [],
): readonly LocalConversationTurn[] {
  const liveTurnIds = new Set<string>()
  for (const entry of liveEntries) {
    const match = /^local-execution:([^:]+):/.exec(entry.id)
    if (match?.[1]) liveTurnIds.add(match[1])
  }
  let cutoff = turns.length
  while (cutoff > 0 && liveTurnIds.has(turns[cutoff - 1]!.turnId)) cutoff--
  return turns.slice(0, cutoff)
}

export interface PersonalRuntimeState {
  readonly loaded: boolean
  readonly loadedScopeKey: string | null
  readonly personal: ConversationViewState
  readonly providerId: string | null
  readonly sentImages?: Readonly<Record<string, readonly DraftImage[]>>
}

export function makePersonalScopeKey(
  record: Pick<LocalConversationRecord, "workspaceId" | "projectId">,
): string {
  return JSON.stringify([record.workspaceId, record.projectId])
}

function dedupeById<T extends { readonly id: string }>(
  base: readonly T[],
  extra: readonly T[],
  limit: number,
): readonly T[] {
  const merged: T[] = []
  const seen = new Set<string>()
  for (const item of [...base, ...extra]) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    merged.push(item)
    if (merged.length >= limit) break
  }
  return merged
}

function dedupeStrings(base: readonly string[], extra: readonly string[]): readonly string[] {
  const merged: string[] = []
  const seen = new Set<string>()
  for (const item of [...base, ...extra]) {
    if (seen.has(item)) continue
    seen.add(item)
    merged.push(item)
  }
  return merged
}

export function mergeLoadedPersonalRuntime(
  current: PersonalRuntimeState | undefined,
  loaded: PersonalRuntimeState,
): { readonly runtime: PersonalRuntimeState; readonly needsPersist: boolean } {
  if (current?.loaded && current.loadedScopeKey === loaded.loadedScopeKey) {
    return { runtime: current, needsPersist: false }
  }
  if (!current) {
    return { runtime: loaded, needsPersist: false }
  }
  if (current.loaded) {
    if (current.personal.draft.revision > loaded.personal.draft.revision) {
      return {
        runtime: { ...current, loadedScopeKey: loaded.loadedScopeKey },
        needsPersist: true,
      }
    }
    return { runtime: loaded, needsPersist: false }
  }

  let needsPersist = false
  let personal = loaded.personal
  if (current.personal.draft.revision > 0) {
    const loadedDraft = loaded.personal.draft
    const currentDraft = current.personal.draft
    const useCurrentText = currentDraft.text.length > 0
    personal = {
      ...loaded.personal,
      draft: {
        ...loadedDraft,
        text: useCurrentText ? currentDraft.text : loadedDraft.text,
        selectionStart: useCurrentText ? currentDraft.selectionStart : loadedDraft.selectionStart,
        selectionEnd: useCurrentText ? currentDraft.selectionEnd : loadedDraft.selectionEnd,
        revision: Math.max(loadedDraft.revision, currentDraft.revision) + 1,
        referenceIds: dedupeStrings(loadedDraft.referenceIds, currentDraft.referenceIds),
        attachmentIds: dedupeStrings(loadedDraft.attachmentIds, currentDraft.attachmentIds),
        annotations: dedupeById(
          loadedDraft.annotations ?? [],
          currentDraft.annotations ?? [],
          MAX_DRAFT_ANNOTATIONS,
        ),
        images: dedupeById(
          loadedDraft.images ?? [],
          currentDraft.images ?? [],
          MAX_DRAFT_IMAGES,
        ),
      },
    }
    needsPersist = true
  }

  const providerId = current.providerId ?? loaded.providerId
  if (current.providerId && current.providerId !== loaded.providerId) {
    needsPersist = true
  }

  const hasCurrentSentImages = Boolean(current.sentImages && Object.keys(current.sentImages).length > 0)
  const sentImages = hasCurrentSentImages
    ? { ...(loaded.sentImages ?? {}), ...current.sentImages }
    : loaded.sentImages
  if (hasCurrentSentImages) {
    needsPersist = true
  }

  return {
    runtime: {
      loaded: true,
      loadedScopeKey: loaded.loadedScopeKey,
      personal,
      providerId,
      ...(sentImages ? { sentImages } : {}),
    },
    needsPersist,
  }
}

export function shouldPersistAgentTitle(input: {
  readonly title: string
  readonly previousAgentTitle: string | undefined
  readonly hadActivity: boolean
  readonly recordTitle: string | undefined
}): boolean {
  return input.hadActivity
    && input.title !== input.previousAgentTitle
    && input.recordTitle !== undefined
    && input.recordTitle !== input.title
}
