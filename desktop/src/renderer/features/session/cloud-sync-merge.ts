/** 桌面云同步投影：云端历史到达后按已确认的序号范围折叠重复的本机轮次。 */
import { extractTimelineTurnId } from "@workbench/workbench-ui/acp"
import type { ConversationTimelineEntry } from "@workbench/workbench-ui/conversation"
import type { LocalExecutionUploadNotice, LocalExecutionSessionState, TeamAssetUseState } from "../../../shared/index.js"

export type SyncedTurnRange = { readonly firstSequence: number; readonly syncedSequence: number }
export type CloudSyncView = {
  readonly uploadFailures?: ReadonlyMap<string, string>
  readonly syncedTurnRanges?: Readonly<Record<string, SyncedTurnRange>>
}

/** 待重试失败保留在对应轮次，成功回执只清除该轮的失败。 */
export function applyCloudUploadNotice(
  state: CloudSyncView,
  update: Pick<LocalExecutionUploadNotice, "turnId" | "failure" | "firstSequence" | "syncedSequence">,
): CloudSyncView {
  const prevFailure = state.uploadFailures?.get(update.turnId)
  const prevRange = state.syncedTurnRanges?.[update.turnId]
  const nextRange = !update.failure && update.firstSequence !== undefined && update.syncedSequence !== undefined
    ? { firstSequence: update.firstSequence, syncedSequence: update.syncedSequence }
    : undefined
  const sameRange = nextRange
    ? prevRange?.firstSequence === nextRange.firstSequence && prevRange?.syncedSequence === nextRange.syncedSequence
    : true
  if (prevFailure === update.failure && sameRange) return state
  const uploadFailures = new Map(state.uploadFailures)
  if (update.failure) uploadFailures.set(update.turnId, update.failure)
  else uploadFailures.delete(update.turnId)
  const syncedTurnRanges = nextRange
    ? { ...state.syncedTurnRanges, [update.turnId]: nextRange }
    : state.syncedTurnRanges
  return { ...state, uploadFailures, ...(syncedTurnRanges ? { syncedTurnRanges } : {}) }
}

/** 取最早仍待处理的上传提示。 */
export function cloudUploadStatus(state?: CloudSyncView): string | undefined {
  return state?.uploadFailures?.values().next().value
}

function extractHistorySequence(entryId: string): number | null {
  const match = /^seq-(\d+)(?:$|:)/.exec(entryId)
  return match ? Number(match[1]) : null
}

/** 保留本机轮次的思考、工具和审批条目，并安放到云端历史原来的位置。 */
export function mergeCloudSyncedTurns(
  baseEntries: readonly ConversationTimelineEntry[],
  executionEntries: readonly ConversationTimelineEntry[],
  syncedTurnRanges?: CloudSyncView["syncedTurnRanges"],
): readonly ConversationTimelineEntry[] {
  let entries: readonly ConversationTimelineEntry[]
  const ranges = syncedTurnRanges ? Object.entries(syncedTurnRanges) : []
  if (!executionEntries.length) {
    entries = baseEntries
  } else if (!ranges.length || !baseEntries.length) {
    entries = [...baseEntries, ...executionEntries]
  } else {
    const byTurn = new Map<string, ConversationTimelineEntry[]>()
    for (const entry of executionEntries) {
      const turnId = extractTimelineTurnId(entry.id)
      if (!turnId) continue
      const list = byTurn.get(turnId) ?? []
      list.push(entry)
      byTurn.set(turnId, list)
    }
    const emittedTurns = new Set<string>()
    const merged: ConversationTimelineEntry[] = []
    for (const entry of baseEntries) {
      const seq = extractHistorySequence(entry.id)
      const matched = seq !== null
        ? ranges.find(([, range]) => seq >= range.firstSequence && seq <= range.syncedSequence)?.[0]
        : undefined
      if (matched && byTurn.has(matched)) {
        if (!emittedTurns.has(matched)) {
          merged.push(...byTurn.get(matched)!)
          emittedTurns.add(matched)
        }
        continue
      }
      merged.push(entry)
    }
    const appendedTurns = new Set<string>()
    for (const entry of executionEntries) {
      const turnId = extractTimelineTurnId(entry.id)
      if (!turnId || (!emittedTurns.has(turnId) && !appendedTurns.has(turnId))) {
        if (turnId) {
          merged.push(...(byTurn.get(turnId) ?? []))
          appendedTurns.add(turnId)
        } else {
          merged.push(entry)
        }
      }
    }
    entries = merged
  }

  return entries
}

/** 团队资产仅在明确不可用时补充说明，正常交付由原有工具卡展示。 */
export function teamAssetDiagnostics(state?: Pick<LocalExecutionSessionState, "teamAssets"> | null): readonly string[] {
  return (state?.teamAssets as readonly TeamAssetUseState[] | undefined)
    ?.filter(asset => asset?.stage === "unavailable")
    .map(asset => `${asset.title}：${asset.message}`) ?? []
}
