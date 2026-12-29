/**
 * 时间线分段的纯函数：把同一 Agent 组里相邻的工具合成一组，判断一轮是否还在进行。
 *
 * 分段只改变展示结构，不改条目顺序与 id；个人展开状态仍按组首工具 id 派生的 key 记录。
 */
import type { ConversationTimelineActivity, ConversationTimelineEntry, ConversationToolBlock } from "./types.js"

type ToolEntry = Extract<ConversationTimelineEntry, { kind: "tool" }>

/** 渲染段：非工具条目原样通过；连续工具收成一组。 */
export type TimelineSegment =
  | { readonly kind: "entry"; readonly entry: ConversationTimelineEntry }
  | { readonly kind: "tool-group"; readonly id: string; readonly tools: readonly ToolEntry[] }

/** 同一 Agent 组内连续 ≥2 个工具合成一段；分段 id 由首个工具 id 派生，供个人状态引用。 */
export function segmentAgentEntries(entries: readonly ConversationTimelineEntry[]): TimelineSegment[] {
  const segments: TimelineSegment[] = []
  let run: ToolEntry[] = []
  const flush = () => {
    if (run.length >= 2) segments.push({ kind: "tool-group", id: `group:${run[0].id}`, tools: run })
    else for (const tool of run) segments.push({ kind: "entry", entry: tool })
    run = []
  }
  const parents = new Set(entries.flatMap(entry => entry.kind === "tool" && !entry.parentToolId ? [entry.id] : []))
  const children = new Map<string, ToolEntry[]>()
  for (const entry of entries) {
    if (entry.kind !== "tool" || !entry.parentToolId || !parents.has(entry.parentToolId)) continue
    const siblings = children.get(entry.parentToolId) ?? []
    siblings.push(entry)
    children.set(entry.parentToolId, siblings)
  }
  for (const entry of entries) {
    if (entry.kind === "tool") {
      if (entry.parentToolId && parents.has(entry.parentToolId)) continue
      run.push(entry, ...(children.get(entry.id) ?? []))
    } else {
      flush()
      segments.push({ kind: "entry", entry })
    }
  }
  flush()
  return segments
}

/** 一轮进行中的判定：有活动推理、流式回答、运行中工具，或末组仍报活动。 */
export function isTurnActive(entries: readonly ConversationTimelineEntry[], activity?: ConversationTimelineActivity | null): boolean {
  if (activity?.active) return true
  return entries.some(entry =>
    (entry.kind === "reasoning" && entry.active)
    || (entry.kind === "tool" && entry.status === "running")
    || (entry.kind === "message" && entry.role === "assistant" && Boolean(entry.streaming)),
  )
}

/** 一轮正文前的过程摘要，完成后可带真实耗时、完成时间及文件变更统计。 */
export type ProcessSummary = {
  readonly id: string
  readonly label: string
  readonly failedCount: number
  readonly hasThought: boolean
  readonly running: boolean
  readonly completedAtMs?: number
  readonly durationMs?: number
  readonly agentName?: string
  readonly changedFilesCount: number
  readonly diffAdded: number
  readonly diffRemoved: number
}

/** 单个工具差异块的增删行数统计。 */
export type ToolDiffStats = {
  readonly added: number
  readonly removed: number
}

function countDiffBlockRows(block: Extract<ConversationToolBlock, { kind: "diff" }>): ToolDiffStats {
  let added = 0
  let removed = 0
  for (const row of block.rows) {
    if (row.kind === "add") added += 1
    else if (row.kind === "remove") removed += 1
  }
  return { added, removed }
}

/** 统计工具结构化差异块中的新增与删除行数；无实际增删时返回 null。 */
export function summarizeToolDiffs(blocks?: readonly ConversationToolBlock[]): ToolDiffStats | null {
  if (!blocks || blocks.length === 0) return null
  let added = 0
  let removed = 0
  for (const block of blocks) {
    if (block.kind !== "diff") continue
    const stats = countDiffBlockRows(block)
    added += stats.added
    removed += stats.removed
  }
  return added > 0 || removed > 0 ? { added, removed } : null
}

/** 一轮内由工具改动的文件汇总（按路径去重累加）。 */
export type TurnChangedFile = {
  readonly path: string
  readonly added: number
  readonly removed: number
}

function extractFilePathFromSummary(summary: string | undefined): string | null {
  if (!summary) return null
  const cleaned = summary.trim().replace(/:\d+(?::\d+)?$/, "").trim()
  if (!cleaned || /\s/.test(cleaned) || cleaned.startsWith("-") || cleaned.endsWith("/")) return null
  if (/^[a-z]+:\/\//i.test(cleaned)) return null
  return cleaned.includes("/") || /\.[a-z0-9_-]{1,12}$/i.test(cleaned) ? cleaned : null
}

/** 汇总一轮内工具修改过的文件及增删行数，按路径去重并累加变更行数。 */
export function deriveTurnChangedFiles(entries: readonly ConversationTimelineEntry[]): readonly TurnChangedFile[] {
  const byPath = new Map<string, { added: number; removed: number }>()
  const record = (path: string, added: number, removed: number) => {
    const current = byPath.get(path)
    if (current) {
      current.added += added
      current.removed += removed
    } else {
      byPath.set(path, { added, removed })
    }
  }

  for (const entry of entries) {
    if (entry.kind !== "tool" || entry.status === "failed") continue
    const summaryPath = extractFilePathFromSummary(entry.summary)
    for (const block of entry.detail?.blocks ?? []) {
      if (block.kind !== "diff") continue
      const targetPath = block.path?.trim() || summaryPath
      if (!targetPath) continue
      const stats = countDiffBlockRows(block)
      record(targetPath, stats.added, stats.removed)
    }
    if (entry.tone === "write" && summaryPath) {
      record(summaryPath, 0, 0)
    }
  }

  return Array.from(byPath.entries(), ([path, stats]) => ({
    path,
    added: stats.added,
    removed: stats.removed,
  }))
}

const REASONING_PREVIEW_MAX_CHARS = 160

/** 剥离推理文本中的常见 Markdown 标记并折叠为空格分隔的单行预览（上限 160 字符）。 */
export function summarizeReasoningText(text: string): string {
  const plain = text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s{0,3}(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*`~]+/g, "")
    .replace(/(^|[^\w])_+|_+([^\w]|$)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim()
  if (plain.length <= REASONING_PREVIEW_MAX_CHARS) return plain
  return `${plain.slice(0, REASONING_PREVIEW_MAX_CHARS - 1).trimEnd()}…`
}

/** 用户消息超过 6 行或 420 字符时默认折叠，保留展开全部入口。 */
export function shouldCollapseUserText(text: string): boolean {
  return text.length > 420 || text.split("\n").length > 6
}

export type TurnProcessSplit = {
  readonly processSummary: ProcessSummary | null
  readonly processSegments: readonly TimelineSegment[]
  readonly finalEntry?: Extract<ConversationTimelineEntry, { kind: "message" | "extension" }>
}

/** 过程有多段或已有完成信息时收成一行，最终正文留在折叠组外。 */
export function splitTurnProcess(
  entries: readonly ConversationTimelineEntry[],
  activity?: ConversationTimelineActivity | null,
  startedAtMs?: number,
): TurnProcessSplit {
  // 若末尾只跟着追尾思考（reasoning），回溯跳过它们：只要紧邻一条助手回复或扩展交互卡片且其后无工具/审批，
  // 仍把它当作 finalEntry 留在折叠区外，避免最终回答或选择题卡片被吞进“思考过程”。
  let finalIndex = -1
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!
    if (entry.kind === "reasoning") continue
    if ((entry.kind === "message" && entry.role === "assistant") || entry.kind === "extension") {
      finalIndex = index
    }
    break
  }
  const finalEntry = finalIndex >= 0
    ? (entries[finalIndex] as Extract<ConversationTimelineEntry, { kind: "message" | "extension" }>)
    : undefined
  const processEntries = finalIndex >= 0
    ? [...entries.slice(0, finalIndex), ...entries.slice(finalIndex + 1)]
    : entries
  const processSegments = segmentAgentEntries(processEntries)
  const turnActive = isTurnActive(entries, activity)
  const completedReply = !turnActive && finalEntry?.kind === "message" ? finalEntry : undefined
  const recordedAtMs = completedReply?.createdAtMs
  const completedAtMs = recordedAtMs !== undefined && Number.isFinite(new Date(recordedAtMs).getTime()) ? recordedAtMs : undefined
  // 历史回复已经记录完成时间，能和紧邻的提问配对时补算耗时。
  const elapsedMs = completedAtMs !== undefined && startedAtMs !== undefined && startedAtMs >= 0 && completedAtMs >= startedAtMs
    ? completedAtMs - startedAtMs : undefined
  const durationMs = completedReply?.runSummary?.durationMs ?? elapsedMs
  if (processSegments.length === 0 || (processSegments.length < 2 && completedAtMs === undefined && durationMs === undefined)) {
    return { processSummary: null, processSegments, finalEntry }
  }
  let thoughtCount = 0
  let toolCount = 0
  let failedCount = 0
  let interactionCount = 0
  let stepRunning = false
  let diffAdded = 0
  let diffRemoved = 0
  for (const entry of processEntries) {
    if (entry.kind === "reasoning") {
      thoughtCount += 1
      if (entry.active) stepRunning = true
    } else if (entry.kind === "tool") {
      toolCount += 1
      if (entry.status === "failed") failedCount += 1
      if (entry.status === "running") stepRunning = true
      const stats = summarizeToolDiffs(entry.detail?.blocks)
      if (stats) {
        diffAdded += stats.added
        diffRemoved += stats.removed
      }
    } else if (entry.kind === "interaction-history") {
      interactionCount += 1
    } else if (entry.kind === "message" && entry.role === "assistant" && entry.streaming) {
      stepRunning = true
    }
  }
  const changedFilesCount = deriveTurnChangedFiles(processEntries).length
  const parts: string[] = []
  if (thoughtCount > 0) parts.push(thoughtCount === 1 ? "思考过程" : `思考 ${thoughtCount} 次`)
  if (toolCount > 0) parts.push(`${toolCount} 个操作`)
  if (interactionCount > 0) parts.push(`${interactionCount} 次审批`)
  return {
    processSummary: {
      id: `process:${processEntries[0]!.id}`,
      label: parts.join(" · ") || "执行过程",
      failedCount,
      hasThought: thoughtCount > 0,
      running: turnActive && (!finalEntry || stepRunning),
      completedAtMs,
      durationMs,
      agentName: completedReply?.runSummary?.agentName,
      changedFilesCount,
      diffAdded,
      diffRemoved,
    },
    processSegments,
    finalEntry,
  }
}

/** 锚点刻度项：只含提问本身的折叠文本与时间，不包含回答摘要。 */
export type MinimapItem = {
  readonly entryId: string
  readonly text: string
  readonly createdAtMs?: number
}

/** 每条用户提问产出一个锚点；空白提问没有跳转价值，直接跳过（仅附件时取附件名摘要）。 */
export function deriveMinimapItems(entries: readonly ConversationTimelineEntry[]): MinimapItem[] {
  return entries.flatMap(entry => {
    if (entry.kind !== "message" || entry.role !== "user") return []
    const text = entry.text.replace(/\s+/g, " ").trim()
      || (entry.attachments?.length ? entry.attachments.map(item => item.label).join(" · ") : "")
    return text ? [{ entryId: entry.id, text, createdAtMs: entry.createdAtMs }] : []
  })
}

/** 格式化已完成助手回复底部的耗时与 Token 用量摘要；缺失字段绝不伪造为 0。 */
export function formatAssistantRunSummary(input: {
  readonly durationMs?: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedTokens?: number
  readonly usageIncomplete?: boolean
}): string {
  const parts: string[] = []
  if (typeof input.durationMs === "number" && Number.isFinite(input.durationMs) && input.durationMs >= 0) {
    parts.push(`${(input.durationMs / 1000).toFixed(1)} 秒`)
  }
  const hasInput = typeof input.inputTokens === "number" && Number.isFinite(input.inputTokens) && input.inputTokens >= 0
  const hasOutput = typeof input.outputTokens === "number" && Number.isFinite(input.outputTokens) && input.outputTokens >= 0
  if (hasInput || hasOutput) {
    const tokenParts: string[] = []
    if (hasInput) tokenParts.push(`输入 ${input.inputTokens!.toLocaleString("en-US")}`)
    if (hasOutput) tokenParts.push(`输出 ${input.outputTokens!.toLocaleString("en-US")}`)
    const suffix = input.usageIncomplete ? "（部分统计）" : ""
    parts.push(`${tokenParts.join(" / ")} Token${suffix}`)
  }
  if (typeof input.cachedTokens === "number" && Number.isFinite(input.cachedTokens) && input.cachedTokens > 0) {
    parts.push(`缓存 ${input.cachedTokens.toLocaleString("en-US")} Token`)
  } else if (!hasInput && !hasOutput && typeof input.cachedTokens === "number" && Number.isFinite(input.cachedTokens) && input.cachedTokens === 0) {
    parts.push("缓存 0 Token")
  }
  return parts.join(" · ")
}

/** 提取支持「从此处分叉」的已完成顶层助手消息轮次 ID；流式、旁路消息或无原生运行锚点的消息返回 null。 */
export function extractForkableTurnId(entry: ConversationTimelineEntry): string | null {
  if (entry.kind !== "message" || entry.role !== "assistant" || entry.streaming || entry.ephemeral) {
    return null
  }
  if (!entry.runSummary?.forkRecordId && !entry.runSummary?.backendRunId) {
    return null
  }
  const match = /^(?:local-turn|local-execution):([^:]+):assistant(?::\d+)?$/.exec(entry.id)
  return match?.[1] ?? null
}
