/**
 * 【功能定义】只读 Trace 日志 Schema v2 JSONL 解析器。
 * 【协作边界】仅解析 `schema_version: 2` 的 `trace.start`、`trace.end`、`span.start`、`span.end`
 *           与 `payload` 记录，忽略旧版本、未知记录或尾部未写完的残行，绝不抛出解析异常或伪造缺失数据。
 */
import type {
  TraceSpanError,
  TraceSpanEvent,
  TraceSpanKind,
  TraceSpanPayload,
  TraceSpanStatus,
} from "../contracts/index.js"

const SPAN_KINDS = new Set<TraceSpanKind>([
  "RUN",
  "AGENT",
  "MODEL",
  "TOOL",
  "CONTEXT",
  "MIDDLEWARE",
  "POLICY",
  "INTERACTION",
  "DB",
])

const SPAN_STATUSES = new Set<TraceSpanStatus>([
  "RUNNING",
  "SUCCESS",
  "FAILED",
  "CANCELLED",
])

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function normalizeSpanKind(raw: string | null, isRootEvent: boolean): TraceSpanKind {
  if (isRootEvent) return "RUN"
  if (!raw) return "AGENT"
  const upper = raw.toUpperCase()
  if (SPAN_KINDS.has(upper as TraceSpanKind)) return upper as TraceSpanKind
  if (upper === "ROOT") return "RUN"
  if (upper === "LLM") return "MODEL"
  if (upper === "NODE") return "MIDDLEWARE"
  return "AGENT"
}

function parseError(raw: unknown, parsed?: Record<string, unknown>): TraceSpanError | null {
  if (isObject(raw)) {
    const type = readString(raw.type) ?? "Error"
    const message = typeof raw.message === "string" ? raw.message : type
    const code = readString(raw.code)
    const frames = Array.isArray(raw.frames)
      ? raw.frames.filter((item): item is string => typeof item === "string")
      : undefined
    return {
      type,
      ...(code ? { code } : {}),
      message,
      ...(frames?.length ? { frames } : {}),
    }
  }
  if (parsed) {
    const errorType = readString(parsed.error_type)
    const statusMessage = readString(parsed.status_message)
    if (errorType || statusMessage) {
      return {
        type: errorType ?? "TraceError",
        message: statusMessage ?? errorType ?? "执行失败",
      }
    }
  }
  return null
}

type MutableSpan = {
  spanId: string
  runId: string
  threadId: string
  parentId: string | null
  name: string
  kind: TraceSpanKind
  status: TraceSpanStatus
  startMs: number
  endMs: number | null
  durationMs: number | null
  attributes: Record<string, unknown>
  payloadIds: Set<string>
  error: TraceSpanError | null
  truncated: boolean
}

function collectPayloadReferences(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    if (value.startsWith("p_") || value.startsWith("payload_") || value.startsWith("pay_")) {
      out.add(value)
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPayloadReferences(item, out)
    return
  }
  if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if ((key.endsWith("_payload_id") || key.endsWith("_ref") || key === "payload_id") && typeof item === "string" && item) {
        out.add(item)
      } else if (key.endsWith("_refs") && Array.isArray(item)) {
        for (const entry of item) {
          if (typeof entry === "string" && entry) out.add(entry)
        }
      } else {
        collectPayloadReferences(item, out)
      }
    }
  }
}

/** 增量聚合同一会话范围内的 Schema v2 Trace JSONL 行。 */
export class TraceLogParser {
  readonly #spans = new Map<string, MutableSpan>()
  readonly #payloads = new Map<string, TraceSpanPayload>()
  readonly #targetThreadId: string | null
  readonly #maxSpans: number
  #truncated = false

  constructor(options: { readonly targetThreadId?: string | null; readonly maxSpans?: number } = {}) {
    this.#targetThreadId = options.targetThreadId ?? null
    this.#maxSpans = options.maxSpans ?? 100_000
  }

  get truncated(): boolean {
    return this.#truncated
  }

  feedChunk(text: string): void {
    const lines = text.split("\n")
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line) continue
      this.feedLine(line)
    }
  }

  feedLine(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (!isObject(parsed) || parsed.schema_version !== 2) return

    const recordType = readString(parsed.event) ?? readString(parsed.record) ?? readString(parsed.type)
    const threadId = readString(parsed.session_id) ?? readString(parsed.thread_id) ?? ""
    if (this.#targetThreadId && threadId !== this.#targetThreadId) {
      return
    }

    if (recordType === "payload") {
      const id = readString(parsed.payload_id) ?? readString(parsed.id)
      if (!id) return
      this.#payloads.set(id, {
        id,
        mime: readString(parsed.mime) ?? "application/json",
        sha256: readString(parsed.sha256) ?? "",
        bytes: readFiniteNumber(parsed.bytes) ?? 0,
        truncated: parsed.truncated === true,
        body: "body" in parsed ? parsed.body : parsed.content ?? null,
      })
      return
    }

    const spanId = readString(parsed.span_id)
    if (!spanId) return
    const runId = readString(parsed.run_id) ?? spanId
    const parentId = readString(parsed.parent_span_id) ?? readString(parsed.parent_id)

    if (recordType === "span.start" || recordType === "trace.start") {
      const existing = this.#spans.get(spanId)
      if (!existing && this.#spans.size >= this.#maxSpans) {
        this.#truncated = true
        return
      }
      const kind = normalizeSpanKind(readString(parsed.kind), recordType === "trace.start")
      const startMs = readFiniteNumber(parsed.start_time_ms ?? parsed.ts_ms ?? parsed.start_ms ?? parsed.timestamp_ms) ?? 0
      const attrs = isObject(parsed.attributes) ? { ...parsed.attributes } : {}
      const payloadIds = existing?.payloadIds ?? new Set<string>()
      collectPayloadReferences(attrs, payloadIds)
      if (Array.isArray(parsed.payload_ids)) {
        for (const pid of parsed.payload_ids) {
          if (typeof pid === "string" && pid) payloadIds.add(pid)
        }
      }
      this.#spans.set(spanId, {
        spanId,
        runId,
        threadId,
        parentId: parentId ?? existing?.parentId ?? null,
        name: readString(parsed.name) ?? kind.toLowerCase(),
        kind,
        status: existing && existing.status !== "RUNNING" ? existing.status : "RUNNING",
        startMs: existing && existing.startMs > 0 ? Math.min(existing.startMs, startMs) : startMs,
        endMs: existing?.endMs ?? null,
        durationMs: existing?.durationMs ?? null,
        attributes: existing ? { ...attrs, ...existing.attributes } : attrs,
        payloadIds,
        error: existing?.error ?? null,
        truncated: Boolean(existing?.truncated || parsed.truncated === true),
      })
      return
    }

    if (recordType === "span.end" || recordType === "trace.end") {
      const existing = this.#spans.get(spanId)
      if (!existing && this.#spans.size >= this.#maxSpans) {
        this.#truncated = true
        return
      }
      const rawStatus = readString(parsed.status)?.toUpperCase() as TraceSpanStatus | undefined
      const status: TraceSpanStatus = rawStatus && SPAN_STATUSES.has(rawStatus) ? rawStatus : "SUCCESS"
      const endMs = readFiniteNumber(parsed.end_time_ms ?? parsed.ts_ms ?? parsed.end_ms ?? parsed.timestamp_ms)
      const endAttrs = isObject(parsed.attributes) ? parsed.attributes : {}
      const mergedAttrs = existing ? { ...existing.attributes, ...endAttrs } : { ...endAttrs }
      const payloadIds = existing?.payloadIds ?? new Set<string>()
      collectPayloadReferences(endAttrs, payloadIds)
      if (Array.isArray(parsed.payload_ids)) {
        for (const pid of parsed.payload_ids) {
          if (typeof pid === "string" && pid) payloadIds.add(pid)
        }
      }
      const explicitStartMs = readFiniteNumber(parsed.start_time_ms ?? parsed.start_ms)
      const startMs = existing?.startMs && existing.startMs > 0
        ? existing.startMs
        : (explicitStartMs ?? endMs ?? 0)
      const durationMs =
        readFiniteNumber(parsed.duration_ms)
        ?? (endMs !== null && startMs > 0 ? Math.max(0, endMs - startMs) : null)
      const kind = existing?.kind ?? normalizeSpanKind(readString(parsed.kind), recordType === "trace.end")
      this.#spans.set(spanId, {
        spanId,
        runId: existing?.runId ?? runId,
        threadId: existing?.threadId || threadId,
        parentId: parentId ?? existing?.parentId ?? null,
        name: existing?.name ?? readString(parsed.name) ?? kind.toLowerCase(),
        kind,
        status,
        startMs,
        endMs,
        durationMs,
        attributes: mergedAttrs,
        payloadIds,
        error: parseError(parsed.error, parsed) ?? existing?.error ?? null,
        truncated: Boolean(existing?.truncated || parsed.truncated === true),
      })
    }
  }

  snapshot(): readonly TraceSpanEvent[] {
    const out: TraceSpanEvent[] = []
    for (const span of this.#spans.values()) {
      const payloads: Record<string, TraceSpanPayload> = {}
      for (const pid of span.payloadIds) {
        const hit = this.#payloads.get(pid)
        if (hit) payloads[pid] = hit
      }
      out.push({
        schemaVersion: 2,
        spanId: span.spanId,
        runId: span.runId,
        threadId: span.threadId,
        parentId: span.parentId,
        name: span.name,
        kind: span.kind,
        status: span.status,
        startMs: span.startMs,
        endMs: span.endMs,
        durationMs: span.durationMs,
        attributes: span.attributes,
        payloads,
        error: span.error,
        truncated: span.truncated,
      })
    }
    out.sort((a, b) => a.startMs - b.startMs || a.spanId.localeCompare(b.spanId))
    return out
  }
}
