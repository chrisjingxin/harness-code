/**
 * 【功能定义】Trace 轨迹纯数据投影：将扁平 Schema v2 Span 列表组装为按 Run 分组的调用树与三轨甘特图条块。
 * 【协作边界】纯函数模块，零 DOM 与全局状态依赖，便于单测直接断言。
 */
import type {
  TraceGanttBar,
  TraceGanttLane,
  TraceRunGroup,
  TraceSpanEvent,
  TraceSpanKind,
  TraceSpanStatus,
  TraceTreeNode,
} from "./types.js"

export function classifyGanttLane(kind: TraceSpanKind, name: string): TraceGanttLane {
  if (kind === "MODEL" || kind === "AGENT") return "Model"
  if (kind === "TOOL" || kind === "DB" || kind === "MIDDLEWARE") return "Tools"
  if (kind === "INTERACTION" || kind === "POLICY" || kind === "CONTEXT") return "Input"
  const lower = name.toLowerCase()
  if (lower.includes("model") || lower.includes("llm")) return "Model"
  if (lower.includes("tool") || lower.includes("db")) return "Tools"
  return "Input"
}

export function formatTraceDuration(durationMs: number | null | undefined): string {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) return "进行中"
  if (durationMs < 1) return "<1 ms"
  if (durationMs < 1000) return `${Math.round(durationMs)} ms`
  const sec = durationMs / 1000
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 2 : 1)} s`
  const min = Math.floor(sec / 60)
  const rem = (sec - min * 60).toFixed(0)
  return `${min}m ${rem}s`
}

export function formatTraceTimestamp(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "—"
  const d = new Date(ms)
  const pad = (n: number, w = 2) => String(n).padStart(w, "0")
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
}

export function formatSpanStatusLabel(status: TraceSpanStatus): string {
  switch (status) {
    case "RUNNING":
      return "运行中"
    case "SUCCESS":
      return "成功"
    case "FAILED":
      return "失败"
    case "CANCELLED":
      return "已取消"
  }
}

function summarizeRunStatus(spans: readonly TraceSpanEvent[]): TraceSpanStatus {
  const rootRun = spans.find(s => s.kind === "RUN" && s.parentId === null)
  if (rootRun) return rootRun.status
  if (spans.some(s => s.status === "RUNNING")) return "RUNNING"
  if (spans.some(s => s.status === "FAILED")) return "FAILED"
  if (spans.some(s => s.status === "CANCELLED")) return "CANCELLED"
  return "SUCCESS"
}

function buildTreeForRun(spans: readonly TraceSpanEvent[]): readonly TraceTreeNode[] {
  const byId = new Map<string, TraceSpanEvent>()
  const childrenMap = new Map<string | null, TraceSpanEvent[]>()
  for (const span of spans) {
    byId.set(span.spanId, span)
  }
  for (const span of spans) {
    const parentKey = span.parentId && byId.has(span.parentId) && span.parentId !== span.spanId
      ? span.parentId
      : null
    const list = childrenMap.get(parentKey)
    if (list) list.push(span)
    else childrenMap.set(parentKey, [span])
  }

  const visited = new Set<string>()
  const makeNode = (span: TraceSpanEvent, depth: number): TraceTreeNode => {
    visited.add(span.spanId)
    const rawChildren = childrenMap.get(span.spanId) ?? []
    rawChildren.sort((a, b) => a.startMs - b.startMs || a.spanId.localeCompare(b.spanId))
    const children = rawChildren
      .filter(child => !visited.has(child.spanId))
      .map(child => makeNode(child, depth + 1))
    return { span, depth, children }
  }

  const rootSpans = [...(childrenMap.get(null) ?? [])]
  rootSpans.sort((a, b) => a.startMs - b.startMs || a.spanId.localeCompare(b.spanId))
  return rootSpans.filter(s => !visited.has(s.spanId)).map(s => makeNode(s, 0))
}

/** 将同一会话的全部 Span 按 `runId` 聚合为有序 `TraceRunGroup[]`。 */
export function buildTraceRunGroups(
  spans: readonly TraceSpanEvent[],
  userPromptsByRunId?: Readonly<Record<string, string>>,
): readonly TraceRunGroup[] {
  if (spans.length === 0) return []
  const byRun = new Map<string, TraceSpanEvent[]>()
  for (const span of spans) {
    const list = byRun.get(span.runId)
    if (list) list.push(span)
    else byRun.set(span.runId, [span])
  }

  const groups: TraceRunGroup[] = []
  for (const [runId, runSpans] of byRun.entries()) {
    const sorted = [...runSpans].sort((a, b) => a.startMs - b.startMs || a.spanId.localeCompare(b.spanId))
    let minStart = Number.POSITIVE_INFINITY
    let maxEnd = 0
    for (const s of sorted) {
      if (s.startMs > 0 && s.startMs < minStart) minStart = s.startMs
      const effectiveEnd = s.endMs ?? (s.durationMs !== null ? s.startMs + s.durationMs : s.startMs)
      if (effectiveEnd > maxEnd) maxEnd = effectiveEnd
    }
    if (!Number.isFinite(minStart)) minStart = 0
    if (maxEnd < minStart) maxEnd = minStart
    const rootRun = sorted.find(s => s.kind === "RUN" && s.parentId === null)
    const attrRunDuration = typeof rootRun?.attributes?.run_duration_ms === "number"
      ? rootRun.attributes.run_duration_ms
      : null
    const durationMs = attrRunDuration ?? rootRun?.durationMs ?? Math.max(0, maxEnd - minStart)
    groups.push({
      runId,
      ...(userPromptsByRunId?.[runId] ? { userPrompt: userPromptsByRunId[runId] } : {}),
      startMs: minStart,
      endMs: maxEnd,
      durationMs,
      status: summarizeRunStatus(sorted),
      spanCount: sorted.length,
      roots: buildTreeForRun(sorted),
      spans: sorted,
    })
  }

  groups.sort((a, b) => a.startMs - b.startMs || a.runId.localeCompare(b.runId))
  return groups
}

/** 计算选定范围内（单轮或全会话）的 Input / Model / Tools 三轨甘特图条块。 */
export function buildGanttBars(
  spans: readonly TraceSpanEvent[],
  nowMs = Date.now(),
): {
  readonly minStartMs: number
  readonly maxEndMs: number
  readonly totalMs: number
  readonly bars: readonly TraceGanttBar[]
} {
  if (spans.length === 0) {
    return { minStartMs: 0, maxEndMs: 0, totalMs: 0, bars: [] }
  }
  let minStart = Number.POSITIVE_INFINITY
  let maxEnd = 0
  const normalized = spans.map(span => {
    const start = span.startMs > 0 ? span.startMs : 0
    const end = span.endMs !== null
      ? Math.max(start, span.endMs)
      : span.durationMs !== null
        ? start + Math.max(0, span.durationMs)
        : span.status === "RUNNING"
          ? Math.max(start + 10, nowMs)
          : start
    if (start < minStart) minStart = start
    if (end > maxEnd) maxEnd = end
    return { span, start, end }
  })
  if (!Number.isFinite(minStart)) minStart = 0
  const totalMs = Math.max(1, maxEnd - minStart)

  const bars: TraceGanttBar[] = normalized.map(({ span, start, end }) => {
    const leftPct = Math.max(0, Math.min(99.5, ((start - minStart) / totalMs) * 100))
    const rawWidthPct = ((end - start) / totalMs) * 100
    const widthPct = Math.max(0.6, Math.min(100 - leftPct, rawWidthPct))
    return {
      spanId: span.spanId,
      runId: span.runId,
      lane: classifyGanttLane(span.kind, span.name),
      label: span.name,
      kind: span.kind,
      status: span.status,
      startMs: start,
      endMs: end,
      durationMs: span.durationMs,
      leftPct,
      widthPct,
    }
  })

  return { minStartMs: minStart, maxEndMs: maxEnd, totalMs, bars }
}
