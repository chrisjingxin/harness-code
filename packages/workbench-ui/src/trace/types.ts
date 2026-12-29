/**
 * 【功能定义】工作台轨迹视图（Trace）前端投影与交互类型。
 * 【协作边界】仅依赖 `@workbench/local-core/contracts` 纯数据契约。
 */
import type {
  TraceLoadResult,
  TraceSpanError,
  TraceSpanEvent,
  TraceSpanKind,
  TraceSpanPayload,
  TraceSpanStatus,
} from "@workbench/local-core/contracts"

export type {
  TraceLoadResult,
  TraceSpanError,
  TraceSpanEvent,
  TraceSpanKind,
  TraceSpanPayload,
  TraceSpanStatus,
}

export type TraceGanttLane = "Input" | "Model" | "Tools"

export interface TraceGanttBar {
  readonly spanId: string
  readonly runId: string
  readonly lane: TraceGanttLane
  readonly label: string
  readonly kind: TraceSpanKind
  readonly status: TraceSpanStatus
  readonly startMs: number
  readonly endMs: number
  readonly durationMs: number | null
  readonly leftPct: number
  readonly widthPct: number
}

export interface TraceTreeNode {
  readonly span: TraceSpanEvent
  readonly depth: number
  readonly children: readonly TraceTreeNode[]
}

export interface TraceRunGroup {
  readonly runId: string
  readonly userPrompt?: string
  readonly startMs: number
  readonly endMs: number
  readonly durationMs: number
  readonly status: TraceSpanStatus
  readonly spanCount: number
  readonly roots: readonly TraceTreeNode[]
  readonly spans: readonly TraceSpanEvent[]
}
