/**
 * 【功能定义】Run → Step 层级调用树：按轮次分组展示所有 Span 节点、类型徽章、终态与耗时，支持节点折叠。
 */
import { IconChevronDown, IconChevronRight } from "@tabler/icons-react"
import { useState } from "react"
import type { ReactElement } from "react"
import { formatSpanStatusLabel, formatTraceDuration } from "./simple.js"
import type { TraceRunGroup, TraceTreeNode } from "./types.js"

export interface TraceTreeProps {
  readonly groups: readonly TraceRunGroup[]
  readonly selectedSpanId: string | null
  readonly onSelectSpan: (spanId: string) => void
}

export function TraceTree({
  groups,
  selectedSpanId,
  onSelectSpan,
}: TraceTreeProps): ReactElement {
  const [collapsedIds, setCollapsedIds] = useState<Readonly<Record<string, boolean>>>({})

  const toggleCollapse = (key: string) => {
    setCollapsedIds(prev => ({ ...prev, [key]: !prev[key] }))
  }

  const renderNode = (node: TraceTreeNode): ReactElement => {
    const { span, depth, children } = node
    const hasChildren = children.length > 0
    const collapsed = Boolean(collapsedIds[span.spanId])
    const selected = span.spanId === selectedSpanId
    const toolOrModelHint =
      typeof span.attributes.tool === "string"
        ? span.attributes.tool
        : typeof span.attributes.tool_name === "string"
          ? span.attributes.tool_name
          : typeof span.attributes.model === "string"
            ? span.attributes.model
            : null

    return (
      <div key={span.spanId} className="wb-trace-tree-branch">
        <div
          className={`wb-trace-tree-row${selected ? " is-selected" : ""}`}
          style={{ paddingLeft: `${10 + depth * 16}px` }}
        >
          {hasChildren ? (
            <button
              type="button"
              className="wb-trace-tree-caret"
              aria-label={collapsed ? `展开 ${span.name}` : `折叠 ${span.name}`}
              aria-expanded={!collapsed}
              onClick={event => {
                event.stopPropagation()
                toggleCollapse(span.spanId)
              }}
            >
              {collapsed ? <IconChevronRight size={13} /> : <IconChevronDown size={13} />}
            </button>
          ) : (
            <span className="wb-trace-tree-caret-spacer" aria-hidden="true" />
          )}
          <button
            type="button"
            className="wb-trace-tree-select"
            aria-current={selected ? "true" : undefined}
            onClick={() => onSelectSpan(span.spanId)}
          >
            <span className="wb-trace-kind-badge" data-kind={span.kind.toLowerCase()}>
              {span.kind}
            </span>
            <span className="wb-trace-tree-name">{span.name}</span>
            {toolOrModelHint ? (
              <span className="wb-trace-tree-hint">{toolOrModelHint}</span>
            ) : null}
            <span className="wb-trace-tree-meta">
              <span className="wb-trace-status-dot" data-status={span.status.toLowerCase()} title={formatSpanStatusLabel(span.status)} />
              <span className="wb-trace-tree-duration">{formatTraceDuration(span.durationMs)}</span>
            </span>
          </button>
        </div>
        {hasChildren && !collapsed ? (
          <div className="wb-trace-tree-children">
            {children.map(renderNode)}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div className="wb-trace-tree" role="tree" aria-label="执行调用树">
      {groups.map((group, idx) => {
        const runKey = `run-group:${group.runId}`
        const runCollapsed = Boolean(collapsedIds[runKey])
        return (
          <section key={group.runId} className="wb-trace-run-group" aria-label={`第 ${idx + 1} 轮运行`}>
            <header className="wb-trace-run-head">
              <button
                type="button"
                className="wb-trace-run-toggle"
                aria-expanded={!runCollapsed}
                onClick={() => toggleCollapse(runKey)}
              >
                {runCollapsed ? <IconChevronRight size={14} /> : <IconChevronDown size={14} />}
                <span className="wb-trace-run-index">Run #{idx + 1}</span>
                <span className="wb-trace-run-prompt">
                  {group.userPrompt ? group.userPrompt : group.runId.slice(0, 12)}
                </span>
              </button>
              <div className="wb-trace-run-stats">
                <span className="wb-trace-status-pill" data-status={group.status.toLowerCase()}>
                  {formatSpanStatusLabel(group.status)}
                </span>
                <span>{group.spanCount} 节点</span>
                <span>{formatTraceDuration(group.durationMs)}</span>
              </div>
            </header>
            {!runCollapsed ? (
              <div className="wb-trace-run-body">
                {group.roots.map(renderNode)}
              </div>
            ) : null}
          </section>
        )
      })}
    </div>
  )
}
