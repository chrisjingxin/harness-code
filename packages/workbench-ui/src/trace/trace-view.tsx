/**
 * 【功能定义】会话轨迹总视图：组合顶部轮次筛选/刷新工具栏、三轨甘特图、Run→Step 调用树与六区节点详情。
 * 【空态与错误准则】无日志、加载失败或文件超限时如实提示原因，绝不编造示例轨迹事件。
 */
import { IconAlertTriangle, IconRefresh, IconTimeline } from "@tabler/icons-react"
import { useEffect, useMemo, useState } from "react"
import type { ReactElement } from "react"
import { TraceGantt } from "./gantt.js"
import { buildTraceRunGroups, formatTraceDuration } from "./simple.js"
import { TraceDetail } from "./trace-detail.js"
import { TraceTree } from "./trace-tree.js"
import type { TraceSpanEvent } from "./types.js"

export interface TraceViewProps {
  readonly status: "idle" | "loading" | "ready" | "error"
  readonly spans: readonly TraceSpanEvent[]
  readonly nativeSessionId?: string | null
  readonly errorMessage?: string | null
  readonly notice?: string | null
  readonly userPromptsByRunId?: Readonly<Record<string, string>>
  readonly onRefresh?: () => void
}

export function TraceView({
  status,
  spans,
  nativeSessionId,
  errorMessage,
  notice,
  userPromptsByRunId,
  onRefresh,
}: TraceViewProps): ReactElement {
  const [selectedRunId, setSelectedRunId] = useState<string>("all")
  const [selectedSpanId, setSelectedSpanId] = useState<string | null>(null)

  const allGroups = useMemo(
    () => buildTraceRunGroups(spans, userPromptsByRunId),
    [spans, userPromptsByRunId],
  )

  useEffect(() => {
    if (selectedRunId !== "all" && !allGroups.some(g => g.runId === selectedRunId)) {
      setSelectedRunId("all")
    }
  }, [allGroups, selectedRunId])

  const visibleGroups = useMemo(
    () => (selectedRunId === "all" ? allGroups : allGroups.filter(g => g.runId === selectedRunId)),
    [allGroups, selectedRunId],
  )

  const visibleSpans = useMemo(
    () => visibleGroups.flatMap(g => g.spans),
    [visibleGroups],
  )

  useEffect(() => {
    if (visibleSpans.length === 0) {
      setSelectedSpanId(null)
      return
    }
    if (!selectedSpanId || !visibleSpans.some(s => s.spanId === selectedSpanId)) {
      const preferred =
        visibleSpans.find(s => s.kind === "RUN" && s.parentId === null)
        ?? visibleSpans[0]
        ?? null
      setSelectedSpanId(preferred ? preferred.spanId : null)
    }
  }, [visibleSpans, selectedSpanId])

  const selectedSpan = useMemo(
    () => (selectedSpanId ? visibleSpans.find(s => s.spanId === selectedSpanId) ?? null : null),
    [visibleSpans, selectedSpanId],
  )

  return (
    <div className="wb-trace-view" role="region" aria-label="会话执行轨迹">
      <header className="wb-trace-toolbar">
        <div className="wb-trace-toolbar-left">
          <IconTimeline size={16} aria-hidden="true" />
          <strong>执行轨迹</strong>
          {nativeSessionId ? (
            <span className="wb-trace-session-chip" title={`原生会话 ID: ${nativeSessionId}`}>
              会话 {nativeSessionId.slice(0, 8)}
            </span>
          ) : null}
          {allGroups.length > 0 ? (
            <label className="wb-trace-run-filter">
              <span className="sr">按轮次筛选</span>
              <select
                aria-label="按轮次筛选轨迹"
                value={selectedRunId}
                onChange={event => setSelectedRunId(event.target.value)}
              >
                <option value="all">全部轮次（{allGroups.length} 轮 / {spans.length} 节点）</option>
                {allGroups.map((group, idx) => (
                  <option key={group.runId} value={group.runId}>
                    Run #{idx + 1} · {formatTraceDuration(group.durationMs)}
                    {group.userPrompt ? ` · ${group.userPrompt.slice(0, 24)}` : ""}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>
        {onRefresh ? (
          <button
            type="button"
            className="wb-trace-refresh-btn"
            disabled={status === "loading"}
            onClick={onRefresh}
            aria-label="刷新轨迹日志"
          >
            <IconRefresh size={14} aria-hidden="true" />
            <span>{status === "loading" ? "加载中…" : "刷新"}</span>
          </button>
        ) : null}
      </header>

      {notice ? (
        <div className="wb-trace-banner" role="status">
          <IconAlertTriangle size={14} aria-hidden="true" />
          <span>{notice}</span>
        </div>
      ) : null}

      {status === "error" ? (
        <div className="wb-trace-empty-state is-error" role="alert">
          <IconAlertTriangle size={22} aria-hidden="true" />
          <h4>无法加载执行轨迹</h4>
          <p>{errorMessage || "轨迹日志文件读取失败或超过安全大小限制。"}</p>
        </div>
      ) : status === "loading" && spans.length === 0 ? (
        <div className="wb-trace-empty-state" role="status">
          <h4>正在读取执行轨迹日志…</h4>
          <p>按工作区指纹与当前会话 ID 检索 Schema v2 轨迹记录。</p>
        </div>
      ) : visibleSpans.length === 0 ? (
        <div className="wb-trace-empty-state" role="status">
          <IconTimeline size={22} aria-hidden="true" />
          <h4>当前会话暂无执行轨迹</h4>
          <p>
            {nativeSessionId
              ? "尚未检索到归属当前会话的 Schema v2 轨迹记录。发送一轮对话后将自动采集并展示。"
              : "当前会话尚未绑定底层原生执行会话；发起第一轮对话后即可查看完整链路轨迹。"}
          </p>
        </div>
      ) : (
        <div className="wb-trace-stage">
          <TraceGantt
            spans={visibleSpans}
            selectedSpanId={selectedSpanId}
            onSelectSpan={setSelectedSpanId}
          />
          <div className="wb-trace-split">
            <TraceTree
              groups={visibleGroups}
              selectedSpanId={selectedSpanId}
              onSelectSpan={setSelectedSpanId}
            />
            <TraceDetail span={selectedSpan} />
          </div>
        </div>
      )}
    </div>
  )
}
