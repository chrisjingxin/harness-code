/**
 * 【功能定义】Schema v2 Span 六区详情面板：
 * 固定展示「参数」「输入」「输出」「用量」「耗时」「错误」六个结构化分区，配合 `FoldText` 折叠长文本，
 * 引用载荷缺失时明确告知而不编造假内容。
 */
import type { ReactElement } from "react"
import { FoldText } from "./fold-text.js"
import { formatSpanStatusLabel, formatTraceDuration, formatTraceTimestamp } from "./simple.js"
import type { TraceSpanEvent, TraceSpanPayload } from "./types.js"

const INPUT_KEYS = [
  "input",
  "prompt",
  "messages",
  "request",
  "args",
  "arguments",
  "query",
  "command",
  "system_ref",
  "message_refs",
  "tools_ref",
  "input_ref",
  "args_ref",
  "command_ref",
  "input_payload_id",
  "request_payload_id",
  "messages_payload_id",
  "args_payload_id",
] as const

const OUTPUT_KEYS = [
  "output",
  "response",
  "result",
  "completion",
  "content",
  "final",
  "reasoning",
  "output_ref",
  "result_ref",
  "summary_ref",
  "output_payload_id",
  "response_payload_id",
  "result_payload_id",
] as const

const USAGE_KEYS = [
  "usage",
  "input_tokens",
  "output_tokens",
  "cached_tokens",
  "cached_read_tokens",
  "total_tokens",
  "cache_hit_ratio",
  "tokens_before",
  "tokens_after",
] as const

const TIMING_KEYS = [
  "run_duration_ms",
  "first_token_ms",
  "wait_ms",
  "lock_wait_ms",
  "projection_ms",
  "ttft_ms",
  "active_ms",
  "retry_wait_ms",
] as const

function isPayloadRefKey(key: string, value: unknown): value is string {
  return (
    typeof value === "string"
    && value.length > 0
    && (key.endsWith("_payload_id") || key.endsWith("_ref") || key === "payload_id" || value.startsWith("p_") || value.startsWith("payload_"))
  )
}

function resolvePayloadSection(
  span: TraceSpanEvent,
  keys: readonly string[],
): {
  readonly inlineData: Record<string, unknown>
  readonly resolvedPayloads: readonly { readonly key: string; readonly payload: TraceSpanPayload }[]
  readonly missingPayloadIds: readonly string[]
} {
  const inlineData: Record<string, unknown> = {}
  const resolvedPayloads: { readonly key: string; readonly payload: TraceSpanPayload }[] = []
  const missingPayloadIds: string[] = []
  const seenPayloads = new Set<string>()

  for (const key of keys) {
    if (!(key in span.attributes)) continue
    const val = span.attributes[key]
    if (key.endsWith("_refs") && Array.isArray(val)) {
      val.forEach((entry, index) => {
        if (typeof entry !== "string" || !entry || seenPayloads.has(entry)) return
        seenPayloads.add(entry)
        const hit = span.payloads[entry]
        if (hit) resolvedPayloads.push({ key: `${key}[${index}]`, payload: hit })
        else missingPayloadIds.push(entry)
      })
    } else if (isPayloadRefKey(key, val)) {
      if (seenPayloads.has(val)) continue
      seenPayloads.add(val)
      const hit = span.payloads[val]
      if (hit) resolvedPayloads.push({ key, payload: hit })
      else missingPayloadIds.push(val)
    } else if (val !== undefined) {
      inlineData[key] = val
    }
  }

  return { inlineData, resolvedPayloads, missingPayloadIds }
}

function readUsageSummary(span: TraceSpanEvent): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const nested = span.attributes.usage
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    for (const [k, v] of Object.entries(nested as Record<string, unknown>)) {
      if (v !== undefined && v !== null) out[k] = v
    }
  }
  for (const key of USAGE_KEYS) {
    if (key === "usage") continue
    const val = span.attributes[key]
    if (val !== undefined && val !== null) out[key] = val
  }
  if (typeof span.attributes.model === "string") {
    out.model = span.attributes.model
  }
  return out
}

export interface TraceDetailProps {
  readonly span: TraceSpanEvent | null
}

export function TraceDetail({ span }: TraceDetailProps): ReactElement {
  if (!span) {
    return (
      <aside className="wb-trace-detail wb-trace-detail-empty" aria-label="节点详情">
        <p>在左侧调用树或上方时间轴中选择任意节点查看六区详情。</p>
      </aside>
    )
  }

  const excludedAttrKeys = new Set<string>([
    ...INPUT_KEYS,
    ...OUTPUT_KEYS,
    ...USAGE_KEYS,
    ...TIMING_KEYS,
  ])
  const parameterAttrs: Record<string, unknown> = {}
  const extraPayloads: TraceSpanPayload[] = []
  const usedPayloadIds = new Set<string>()

  const inputData = resolvePayloadSection(span, INPUT_KEYS)
  const outputData = resolvePayloadSection(span, OUTPUT_KEYS)
  for (const item of inputData.resolvedPayloads) usedPayloadIds.add(item.payload.id)
  for (const item of outputData.resolvedPayloads) usedPayloadIds.add(item.payload.id)

  for (const [k, v] of Object.entries(span.attributes)) {
    if (excludedAttrKeys.has(k)) continue
    parameterAttrs[k] = v
  }
  for (const payload of Object.values(span.payloads)) {
    if (!usedPayloadIds.has(payload.id)) {
      extraPayloads.push(payload)
    }
  }

  const usageSummary = readUsageSummary(span)
  const timingExtras: Array<[string, unknown]> = []
  for (const key of TIMING_KEYS) {
    if (span.attributes[key] !== undefined && span.attributes[key] !== null) {
      timingExtras.push([key, span.attributes[key]])
    }
  }

  const hasInput =
    Object.keys(inputData.inlineData).length > 0
    || inputData.resolvedPayloads.length > 0
    || inputData.missingPayloadIds.length > 0
  const hasOutput =
    Object.keys(outputData.inlineData).length > 0
    || outputData.resolvedPayloads.length > 0
    || outputData.missingPayloadIds.length > 0
    || extraPayloads.length > 0

  return (
    <aside className="wb-trace-detail" aria-label={`节点详情 ${span.name}`}>
      <header className="wb-trace-detail-head">
        <div className="wb-trace-detail-title-row">
          <span className="wb-trace-kind-badge" data-kind={span.kind.toLowerCase()}>
            {span.kind}
          </span>
          <h4>{span.name}</h4>
          <span className="wb-trace-status-pill" data-status={span.status.toLowerCase()}>
            {formatSpanStatusLabel(span.status)}
          </span>
        </div>
        <div className="wb-trace-detail-ids">
          <span>Span: <code>{span.spanId}</code></span>
          <span>Run: <code>{span.runId}</code></span>
          {span.parentId ? <span>Parent: <code>{span.parentId}</code></span> : null}
        </div>
      </header>

      <div className="wb-trace-detail-sections">
        {/* 1. 参数 */}
        <section className="wb-trace-section" aria-label="参数">
          <h5>参数</h5>
          {Object.keys(parameterAttrs).length > 0 ? (
            <FoldText value={parameterAttrs} />
          ) : (
            <p className="wb-trace-section-muted">该节点未记录额外结构化参数。</p>
          )}
        </section>

        {/* 2. 输入 */}
        <section className="wb-trace-section" aria-label="输入">
          <h5>输入</h5>
          {hasInput ? (
            <div className="wb-trace-payload-list">
              {Object.keys(inputData.inlineData).length > 0 ? (
                <FoldText value={inputData.inlineData} />
              ) : null}
              {inputData.resolvedPayloads.map(({ key, payload }) => (
                <div key={payload.id} className="wb-trace-payload-card">
                  <div className="wb-trace-payload-meta">
                    <span>{key}</span>
                    <span>{payload.mime} · {payload.bytes.toLocaleString("en-US")} B</span>
                    {payload.truncated ? <span className="wb-trace-trunc-tag">采集截断</span> : null}
                  </div>
                  <FoldText value={payload.body} />
                </div>
              ))}
              {inputData.missingPayloadIds.map(id => (
                <p key={id} className="wb-trace-section-muted">
                  载荷 <code>{id}</code> 不在当前读取范围内。
                </p>
              ))}
            </div>
          ) : (
            <p className="wb-trace-section-muted">无输入载荷。</p>
          )}
        </section>

        {/* 3. 输出 */}
        <section className="wb-trace-section" aria-label="输出">
          <h5>输出</h5>
          {hasOutput ? (
            <div className="wb-trace-payload-list">
              {Object.keys(outputData.inlineData).length > 0 ? (
                <FoldText value={outputData.inlineData} />
              ) : null}
              {outputData.resolvedPayloads.map(({ key, payload }) => (
                <div key={payload.id} className="wb-trace-payload-card">
                  <div className="wb-trace-payload-meta">
                    <span>{key}</span>
                    <span>{payload.mime} · {payload.bytes.toLocaleString("en-US")} B</span>
                    {payload.truncated ? <span className="wb-trace-trunc-tag">采集截断</span> : null}
                  </div>
                  <FoldText value={payload.body} />
                </div>
              ))}
              {extraPayloads.map(payload => (
                <div key={payload.id} className="wb-trace-payload-card">
                  <div className="wb-trace-payload-meta">
                    <span>关联载荷 {payload.id}</span>
                    <span>{payload.mime} · {payload.bytes.toLocaleString("en-US")} B</span>
                    {payload.truncated ? <span className="wb-trace-trunc-tag">采集截断</span> : null}
                  </div>
                  <FoldText value={payload.body} />
                </div>
              ))}
              {outputData.missingPayloadIds.map(id => (
                <p key={id} className="wb-trace-section-muted">
                  载荷 <code>{id}</code> 不在当前读取范围内。
                </p>
              ))}
            </div>
          ) : (
            <p className="wb-trace-section-muted">无输出载荷。</p>
          )}
        </section>

        {/* 4. 用量 */}
        <section className="wb-trace-section" aria-label="用量">
          <h5>用量</h5>
          {Object.keys(usageSummary).length > 0 ? (
            <dl className="wb-trace-kv-grid">
              {Object.entries(usageSummary).map(([key, val]) => (
                <div key={key} className="wb-trace-kv-item">
                  <dt>{key}</dt>
                  <dd>
                    {key === "cache_hit_ratio" && typeof val === "number"
                      ? `${(val * 100).toFixed(1)}%`
                      : typeof val === "number"
                        ? val.toLocaleString("en-US")
                        : String(val)}
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="wb-trace-section-muted">该节点无 Token 用量记录。</p>
          )}
        </section>

        {/* 5. 耗时 */}
        <section className="wb-trace-section" aria-label="耗时">
          <h5>耗时</h5>
          <dl className="wb-trace-kv-grid">
            <div className="wb-trace-kv-item">
              <dt>总耗时</dt>
              <dd>{formatTraceDuration(span.durationMs)}</dd>
            </div>
            <div className="wb-trace-kv-item">
              <dt>开始时间</dt>
              <dd>{formatTraceTimestamp(span.startMs)}</dd>
            </div>
            <div className="wb-trace-kv-item">
              <dt>结束时间</dt>
              <dd>{formatTraceTimestamp(span.endMs)}</dd>
            </div>
            {timingExtras.map(([key, val]) => (
              <div key={key} className="wb-trace-kv-item">
                <dt>{key}</dt>
                <dd>{typeof val === "number" ? `${val.toLocaleString("en-US")} ms` : String(val)}</dd>
              </div>
            ))}
          </dl>
        </section>

        {/* 6. 错误 */}
        <section className="wb-trace-section" aria-label="错误">
          <h5>错误</h5>
          {span.error ? (
            <div className="wb-trace-error-box" role="alert">
              <div className="wb-trace-error-title">
                <strong>{span.error.type}</strong>
                {span.error.code ? <code>{span.error.code}</code> : null}
              </div>
              <p className="wb-trace-error-msg">{span.error.message}</p>
              {span.error.frames?.length ? (
                <FoldText value={span.error.frames.join("\n")} maxLines={10} />
              ) : null}
            </div>
          ) : (
            <p className="wb-trace-section-muted">无错误。</p>
          )}
        </section>
      </div>
    </aside>
  )
}
