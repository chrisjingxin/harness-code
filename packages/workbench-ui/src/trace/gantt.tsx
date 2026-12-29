/**
 * 【功能定义】Input / Model / Tools 三轨执行时间轴甘特图：
 * 支持时间标尺刻度、状态着色、选中高亮以及点击时间块联动定位调用树与详情区。
 */
import { useMemo } from "react"
import type { ReactElement } from "react"
import { buildGanttBars, formatSpanStatusLabel, formatTraceDuration } from "./simple.js"
import type { TraceGanttBar, TraceGanttLane, TraceSpanEvent } from "./types.js"

const LANES: readonly { readonly id: TraceGanttLane; readonly label: string }[] = [
  { id: "Input", label: "Input" },
  { id: "Model", label: "Model" },
  { id: "Tools", label: "Tools" },
]

const TICKS = [0, 0.25, 0.5, 0.75, 1] as const

export interface TraceGanttProps {
  readonly spans: readonly TraceSpanEvent[]
  readonly selectedSpanId: string | null
  readonly onSelectSpan: (spanId: string) => void
}

export function TraceGantt({
  spans,
  selectedSpanId,
  onSelectSpan,
}: TraceGanttProps): ReactElement {
  const { totalMs, bars } = useMemo(() => buildGanttBars(spans), [spans])

  const barsByLane = useMemo(() => {
    const map: Record<TraceGanttLane, TraceGanttBar[]> = {
      Input: [],
      Model: [],
      Tools: [],
    }
    for (const bar of bars) {
      map[bar.lane].push(bar)
    }
    return map
  }, [bars])

  return (
    <section className="wb-trace-gantt" aria-label="执行时间轴甘特图">
      <div className="wb-trace-gantt-ruler" aria-hidden="true">
        <span className="wb-trace-gantt-lane-head">轨道</span>
        <div className="wb-trace-gantt-ticks">
          {TICKS.map(ratio => (
            <span
              key={ratio}
              className="wb-trace-gantt-tick"
              style={{ left: `${ratio * 100}%` }}
            >
              {ratio === 0 ? "0 ms" : formatTraceDuration(totalMs * ratio)}
            </span>
          ))}
        </div>
      </div>
      <div className="wb-trace-gantt-lanes">
        {LANES.map(lane => {
          const laneBars = barsByLane[lane.id]
          return (
            <div key={lane.id} className="wb-trace-gantt-row" data-lane={lane.id.toLowerCase()}>
              <div className="wb-trace-gantt-lane-label">
                <span>{lane.label}</span>
                <small>{laneBars.length}</small>
              </div>
              <div className="wb-trace-gantt-track">
                {laneBars.map(bar => {
                  const selected = bar.spanId === selectedSpanId
                  const title = `${bar.label} (${bar.kind}) · ${formatSpanStatusLabel(bar.status)} · ${formatTraceDuration(bar.durationMs)}`
                  return (
                    <button
                      key={bar.spanId}
                      type="button"
                      className={`wb-trace-gantt-bar${selected ? " is-selected" : ""}`}
                      data-lane={lane.id.toLowerCase()}
                      data-status={bar.status.toLowerCase()}
                      style={{
                        left: `${bar.leftPct}%`,
                        width: `${bar.widthPct}%`,
                      }}
                      title={title}
                      aria-label={title}
                      aria-pressed={selected}
                      onClick={() => onSelectSpan(bar.spanId)}
                    >
                      <span className="wb-trace-gantt-bar-text">{bar.label}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}
