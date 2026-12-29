/**
 * 【功能定义】只读执行轨迹（Trace）Schema v2 跨进程纯数据契约。
 * 【协作边界】浏览器与服务端共用纯 TypeScript 类型定义，零 Node/DOM/具体 Agent 依赖。
 */
import type { LocalResult } from "./result.js"

export type TraceSpanKind =
  | "RUN"
  | "AGENT"
  | "MODEL"
  | "TOOL"
  | "CONTEXT"
  | "MIDDLEWARE"
  | "POLICY"
  | "INTERACTION"
  | "DB"

export type TraceSpanStatus = "RUNNING" | "SUCCESS" | "FAILED" | "CANCELLED"

export interface TraceSpanPayload {
  readonly id: string
  readonly mime: string
  readonly sha256: string
  readonly bytes: number
  readonly truncated: boolean
  readonly body: unknown
}

export interface TraceSpanError {
  readonly type: string
  readonly code?: string | null
  readonly message: string
  readonly frames?: readonly string[]
}

export interface TraceSpanEvent {
  readonly schemaVersion: 2
  readonly spanId: string
  readonly runId: string
  readonly threadId: string
  readonly parentId: string | null
  readonly name: string
  readonly kind: TraceSpanKind
  readonly status: TraceSpanStatus
  readonly startMs: number
  readonly endMs: number | null
  readonly durationMs: number | null
  readonly attributes: Readonly<Record<string, unknown>>
  readonly payloads: Readonly<Record<string, TraceSpanPayload>>
  readonly error: TraceSpanError | null
  readonly truncated: boolean
}

export interface TraceLoadResult {
  readonly conversationId: string
  readonly nativeSessionId: string | null
  readonly spans: readonly TraceSpanEvent[]
  readonly truncated?: boolean
  readonly notice?: string
}

/** 前端消费的只读执行轨迹读取与增量更新订阅端口。 */
export interface LocalTraceHost {
  load(conversationId: string): Promise<LocalResult<TraceLoadResult>>
  onUpdated?(listener: (payload: TraceLoadResult) => void): () => void
}
