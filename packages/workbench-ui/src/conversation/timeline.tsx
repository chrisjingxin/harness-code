/**
 * 对话时间线：按调用方给定顺序展示消息、推理、普通工具文本及已处理交互。
 *
 * 工作台装配方提供当前会话的显示值和个人状态，本组件只负责阅读、展开与滚动；
 * Markdown、头像和复制动作复用公共视图，不访问 Agent、项目服务或旧 Web 控制器。
 *
 * 显示条目 → 按相邻 Agent 内容分组 → 渲染消息/工具 → 按个人锚点恢复或跟随滚动。
 */
import { IconArrowDown, IconBrain, IconCheck, IconChevronRight, IconCopy, IconFolder, IconGitFork, IconLoader2, IconMessages, IconTool } from "@tabler/icons-react"
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { ReactElement, ReactNode } from "react"

import { FileTypeIcon } from "../common/index.js"
import { formatElapsed } from "../common/index.js"
import { Markdown } from "../rendering/index.js"
import type { RenderingActions } from "../rendering/index.js"
import { AnnotatedUserMessage } from "./annotations.js"
import { Disclosure } from "./disclosure.js"
import { MessageImagesBar } from "./image-attachments.js"
import { SelectionToolbar } from "./selection-toolbar.js"
import {
  deriveMinimapItems,
  deriveTurnChangedFiles,
  extractForkableTurnId,
  formatAssistantRunSummary,
  isTurnActive,
  shouldCollapseUserText,
  splitTurnProcess,
  summarizeReasoningText,
  type ProcessSummary,
  type TimelineSegment,
  type TurnChangedFile,
} from "./timeline-model.js"
import { TimelineMinimap } from "./timeline-minimap.js"
import { ConversationToolCard } from "./tool-card.js"
import type { ConversationTimelineActivity, ConversationTimelineEntry, ConversationTimelineProps } from "./types.js"
import { useScrollFade } from "./use-scroll-fade.js"
import { useTimelineScroll } from "./use-timeline-scroll.js"

type MessageEntry = Extract<ConversationTimelineEntry, { kind: "message" }>

/** 以完整 scope 切开组件实例，避免相同条目 ID 在账号或会话切换时串用本地引用。 */
export function ConversationTimeline(props: ConversationTimelineProps): ReactElement {
  const { namespace, ownerId, contextId, conversationId } = props.scope
  const scopeKey = JSON.stringify([namespace, ownerId, contextId, conversationId])
  return <ConversationTimelineInstance key={scopeKey} {...props} />
}

function ConversationTimelineInstance(props: ConversationTimelineProps): ReactElement {
  const {
    entries,
    visible,
    scope,
    viewState,
    onViewChange,
    onResolveImagePreview,
    onForkTurn,
    forkDisabled = false,
    forkDisabledReason,
    rendering,
    activity,
    contentRevision,
  } = props
  // 已结束的推理保留在时间线里渲染成可折叠行；空回答仍不显示。
  const visibleEntries = useMemo(
    () => entries.filter(entry =>
      !(entry.kind === "message" && entry.role === "assistant" && !entry.streaming && entry.text.trim().length === 0),
    ),
    [entries],
  )
  const entryIds = useMemo(() => visibleEntries.map(entry => entry.id), [visibleEntries])
  /* 进场动效只对挂载后新出现的条目播放：首屏 id 快照进 ref，历史加载与滚动恢复不播。 */
  const initialEntryIds = useRef<ReadonlySet<string> | null>(null)
  if (initialEntryIds.current === null) initialEntryIds.current = new Set(entryIds)
  const mountedEntryIds = initialEntryIds.current
  const isNewEntry = useCallback((id: string) => !mountedEntryIds.has(id), [mountedEntryIds])
  const lastId = visibleEntries.at(-1)?.id ?? null
  const groups = useMemo(() => groupEntries(visibleEntries), [visibleEntries])
  const turnPrefix = lastId && localExecutionTurnPrefix(lastId)
  // 本轮追加的用户指令会另起一组，但此前仍在运行的工具可以继续扫光。
  const liveEntries = !visible ? [] : turnPrefix
    ? visibleEntries.filter(entry => entry.id.startsWith(`${turnPrefix}:`))
    : groups.at(-1) ?? []
  // 按工具出现顺序选中第一个运行项，后启动的并行工具不抢焦点。
  const runningTool = liveEntries.find(entry => entry.kind === "tool" && entry.status === "running")
  const activeThought = liveEntries.find(entry => entry.kind === "reasoning" && entry.active)
  const shimmerEntryId = (runningTool ?? activeThought)?.id
  // 工具已结束、下一步还没到达时，整轮仍在执行；正文开始流式输出后由光标提示。
  const shimmerStatus = visible && activity?.active === true && !shimmerEntryId
    && !liveEntries.some(entry => isAssistant(entry) && entry.streaming)
  const isStreaming = Boolean(activity?.active) || liveEntries.some(entry => isAssistant(entry) && Boolean(entry.streaming))
  const scroll = useTimelineScroll({
    scope,
    visible,
    streaming: isStreaming,
    contentRevision,
    entryIds,
    saved: viewState.scroll,
    onChange: onViewChange,
  })
  useEffect(() => {
    const target = props.revealTarget
    if (!visible || !target || !entryIds.includes(target.entryId)) return
    // 强调原稳定条目，不复制正文或改写 Markdown/工具内容；切换定位时移除旧强调。
    const element = Array.from(scroll.scrollerRef.current?.querySelectorAll<HTMLElement>("[data-conversation-entry-id]") ?? [])
      .find(item => item.dataset.conversationEntryId === target.entryId)
    element?.setAttribute("data-search-target", "true")
    const frame = requestAnimationFrame(() => scroll.scrollToEntry(target.entryId))
    return () => { cancelAnimationFrame(frame); element?.removeAttribute("data-search-target") }
  }, [visible, props.revealTarget?.token, props.revealTarget?.entryId, contentRevision, scope.conversationId])
  const minimapItems = useMemo(() => deriveMinimapItems(visibleEntries), [visibleEntries])
  const viewActionRef = useRef({ scope, viewState, onViewChange })
  viewActionRef.current = { scope, viewState, onViewChange }
  const toggleTool = useCallback((id: string) => {
    const cur = viewActionRef.current
    cur.onViewChange?.(cur.scope, { kind: "tool", entryId: id, expanded: !cur.viewState.expandedTools.includes(id) })
  }, [])
  const toggleOutput = useCallback((id: string) => {
    const cur = viewActionRef.current
    cur.onViewChange?.(cur.scope, { kind: "output", entryId: id, expanded: !cur.viewState.expandedOutputs.includes(id) })
  }, [])
  const timelineRef = useRef<HTMLDivElement | null>(null)

  return (
    <div className="wb-conversation" hidden={!visible} inert={!visible}>
      <div ref={scroll.scrollerRef} className="wb-conversation-scroll" onScroll={scroll.onScroll}>
        <div ref={timelineRef} className="wb-conversation-timeline" role="log" aria-relevant="additions" aria-label="对话与工具时间线">
          {visibleEntries.length === 0 ? (
            <div className="wb-conversation-empty" data-selection-ignore="true" role="status">
              <span className="wb-conversation-empty-icon" aria-hidden="true"><IconMessages size={28} stroke={1.5} /></span>
              <span className="wb-conversation-empty-title">开始与 Agent 协作</span>
              <span className="wb-conversation-empty-body">发送第一条消息后，这里会显示 Agent 的回答、工具调用与审批记录。</span>
            </div>
          ) : groups.map((group, index) => {
            const nextGroup = groups[index + 1]
            const hasCheckpointCard = nextGroup?.length === 1
              && nextGroup[0]?.kind === "extension"
              && Boolean(nextGroup[0].coversChangedFiles)
            return (
              <Fragment key={group[0].id}>
              {props.revealTarget && group.some(entry => entry.id === props.revealTarget!.entryId) && <SearchMatchNotice target={props.revealTarget} />}
              <TimelineGroup
                revealEntryId={props.revealTarget?.entryId}
                entries={group}
                lastId={lastId}
                isNewEntry={isNewEntry}
                expandedTools={viewState.expandedTools}
                expandedOutputs={viewState.expandedOutputs}
                onToggleTool={onViewChange ? toggleTool : undefined}
                onToggleOutput={onViewChange ? toggleOutput : undefined}
                onResolveImagePreview={onResolveImagePreview}
                onForkTurn={onForkTurn}
                forkDisabled={forkDisabled}
                forkDisabledReason={forkDisabledReason}
                rendering={rendering}
                activity={index === groups.length - 1 ? activity : null}
                shimmerStatus={index === groups.length - 1 && shimmerStatus}
                shimmerEntryId={shimmerEntryId}
                previousEntry={groups[index - 1]?.at(-1)}
                hasCheckpointCard={hasCheckpointCard}
              />
              </Fragment>
            )
          })}
          {/* 刚发出提问时，状态行先显示在提问下方。 */}
          {activity && !groups.at(-1)?.some(isAgentGroupEntry) ? (
            <div className="wb-conversation-agent-group">
              <ActivityStatus activity={activity} shimmer={shimmerStatus} />
            </div>
          ) : null}
          {scroll.anchorUnavailable ? (
            <p className="wb-conversation-anchor-notice" data-selection-ignore="true" role="status">原阅读位置暂不可用，已定位到可见内容。</p>
          ) : null}
          {scroll.showBottomButton ? (
            <button
              type="button"
              className="wb-conversation-to-bottom"
              data-selection-ignore="true"
              data-new={scroll.hasNewOutput}
              aria-label={scroll.hasNewOutput ? "跳到最新输出" : "回到底部"}
              onClick={scroll.scrollToBottom}
            >
              <IconArrowDown aria-hidden="true" />
              {scroll.hasNewOutput ? <span aria-hidden="true" className="wb-conversation-to-bottom-dot" /> : null}
            </button>
          ) : null}
        </div>
      </div>
      <TimelineMinimap scrollerRef={scroll.scrollerRef} items={minimapItems} onJump={scroll.scrollToEntry} />
      <SelectionToolbar
        containerRef={timelineRef}
        enabled={Boolean(visible && props.onAddSelectionToChat)}
        onAddToChat={selection => props.onAddSelectionToChat?.(selection)}
      />
    </div>
  )
}

/** 只提示位置，正文仍由下方原条目渲染一次。 */
function SearchMatchNotice({ target }: { target: NonNullable<ConversationTimelineProps["revealTarget"]> }): ReactElement {
  const sequence = /^seq-(\d+)$/.exec(target.entryId)?.[1]
  return <div className="search-location-match" data-selection-ignore="true" role="status">
    {sequence ? `已定位到第 ${sequence} 条已上传消息。` : "已定位到原消息。"}
  </div>
}

function localExecutionTurnPrefix(entryId: string): string | null {
  const match = /^(local-execution:[^:]+):/.exec(entryId)
  return match?.[1] ?? null
}

/** 一轮 Agent 内部按思考/工具自然分段的多个正文保持同组；历史中的独立相邻助手回复仍各自成组。 */
function groupEntries(entries: readonly ConversationTimelineEntry[]): ConversationTimelineEntry[][] {
  const groups: ConversationTimelineEntry[][] = []
  for (let index = 0; index < entries.length; index += 1) {
    const item = entries[index]
    if (!isAssistant(item) && !isAgentContinuation(item)) {
      groups.push([item])
      continue
    }
    const group = [item]
    let hasAssistant = isAssistant(item)
    let prev = item
    while (index + 1 < entries.length) {
      const next = entries[index + 1]
      if (isAssistant(next)) {
        const sameLocalTurn = localExecutionTurnPrefix(item.id) !== null
          && localExecutionTurnPrefix(item.id) === localExecutionTurnPrefix(next.id)
        // 工具/思考后续接的正文或同一本机轮次的连续分段保持同组，避免多插一行 Agent 名称栏。
        if (hasAssistant && !isAgentContinuation(prev) && !sameLocalTurn) break
        hasAssistant = true
      } else if (!isAgentContinuation(next)) {
        break
      }
      index += 1
      group.push(next)
      prev = next
    }
    groups.push(group)
  }
  return groups
}

function isAssistant(entry: ConversationTimelineEntry): entry is MessageEntry {
  return entry.kind === "message" && entry.role === "assistant"
}

function isAgentContinuation(entry: ConversationTimelineEntry): boolean {
  return entry.kind === "reasoning" || entry.kind === "tool" || entry.kind === "interaction-history"
}

/** Agent 组成分：Agent 回答或它的工具/推理延续。 */
function isAgentGroupEntry(entry: ConversationTimelineEntry): boolean {
  return isAssistant(entry) || isAgentContinuation(entry)
}

function touchesTimelineEntry(entries: readonly ConversationTimelineEntry[], id: string | null | undefined): boolean {
  return Boolean(id && entries.some(entry => entry.id === id))
}

type TimelineGroupProps = {
  revealEntryId?: string
  entries: readonly ConversationTimelineEntry[]
  lastId: string | null
  isNewEntry: (id: string) => boolean
  shimmerEntryId?: string
  expandedTools: readonly string[]
  expandedOutputs: readonly string[]
  onToggleTool?: (id: string) => void
  onToggleOutput?: (id: string) => void
  onResolveImagePreview?: (imageId: string) => Promise<string | null>
  onForkTurn?: (turnId: string) => void
  forkDisabled?: boolean
  forkDisabledReason?: string
  rendering?: RenderingActions
  activity?: ConversationTimelineActivity | null
  shimmerStatus: boolean
  previousEntry?: ConversationTimelineEntry
  hasCheckpointCard?: boolean
}

function areTimelineGroupPropsEqual(prev: TimelineGroupProps, next: TimelineGroupProps): boolean {
  if (prev.entries.length !== next.entries.length) return false
  for (let i = 0; i < prev.entries.length; i += 1) {
    if (prev.entries[i] !== next.entries[i]) return false
  }
  if (prev.expandedTools !== next.expandedTools
    || prev.expandedOutputs !== next.expandedOutputs
    || prev.onToggleTool !== next.onToggleTool
    || prev.onToggleOutput !== next.onToggleOutput
    || prev.onResolveImagePreview !== next.onResolveImagePreview
    || prev.onForkTurn !== next.onForkTurn
    || prev.forkDisabled !== next.forkDisabled
    || prev.forkDisabledReason !== next.forkDisabledReason
    || prev.rendering !== next.rendering
    || prev.activity !== next.activity
    || prev.shimmerStatus !== next.shimmerStatus
    || prev.hasCheckpointCard !== next.hasCheckpointCard
    || prev.previousEntry !== next.previousEntry
    || prev.isNewEntry !== next.isNewEntry) {
    return false
  }
  if (prev.lastId !== next.lastId && (touchesTimelineEntry(prev.entries, prev.lastId) || touchesTimelineEntry(next.entries, next.lastId))) {
    return false
  }
  if (prev.shimmerEntryId !== next.shimmerEntryId && (touchesTimelineEntry(prev.entries, prev.shimmerEntryId) || touchesTimelineEntry(next.entries, next.shimmerEntryId))) {
    return false
  }
  if (prev.revealEntryId !== next.revealEntryId && (touchesTimelineEntry(prev.entries, prev.revealEntryId) || touchesTimelineEntry(next.entries, next.revealEntryId))) {
    return false
  }
  return true
}

const TimelineGroup = memo(function TimelineGroup({
  revealEntryId,
  entries,
  lastId,
  isNewEntry,
  shimmerEntryId,
  expandedTools,
  expandedOutputs,
  onToggleTool,
  onToggleOutput,
  onResolveImagePreview,
  onForkTurn,
  forkDisabled = false,
  forkDisabledReason,
  rendering,
  activity,
  shimmerStatus,
  previousEntry,
  hasCheckpointCard = false,
}: TimelineGroupProps): ReactElement {
  const agentGroup = entries.some(entry => isAgentContinuation(entry))
  const assistant = entries.find(isAssistant)
  if (!agentGroup && entries.length === 1) {
    const row = <TimelineRow entry={entries[0]} enter={isNewEntry(entries[0].id)} lastId={lastId} expandedTools={expandedTools} expandedOutputs={expandedOutputs} onToggleTool={onToggleTool} onToggleOutput={onToggleOutput} onResolveImagePreview={onResolveImagePreview} onForkTurn={onForkTurn} forkDisabled={forkDisabled} forkDisabledReason={forkDisabledReason} rendering={rendering} />
    if (!activity || !assistant) return row
    return <div className="wb-conversation-agent-group">{row}<ActivityStatus activity={activity} shimmer={shimmerStatus} /></div>
  }
  /* 整组同时出现时只播一次组级动效；组已存在、后续追加的单条仍各自播进入。 */
  const groupIsNew = entries.every(entry => isNewEntry(entry.id))
  const startedAtMs = previousEntry?.kind === "message" && previousEntry.role === "user" ? previousEntry.createdAtMs : undefined
  const { processSummary, processSegments, finalEntry } = splitTurnProcess(entries, activity, startedAtMs)
  if (revealEntryId && entries.some(entry => entry.id === revealEntryId)) expandedTools = [...expandedTools,
    ...(processSummary ? [processSummary.id] : []), ...processSegments.filter(segment => segment.kind === "tool-group").map(segment => segment.id)]
  const segmentProps = { groupIsNew, lastId, isNewEntry, expandedTools, expandedOutputs, onToggleTool, onToggleOutput, rendering, shimmerEntryId }
  const shimmerProcess = shimmerStatus && processSummary?.running === true
  const changedFiles = !hasCheckpointCard && !isTurnActive(entries, activity) ? deriveTurnChangedFiles(entries) : []
  return (
    <div className="wb-conversation-agent-group" data-enter={groupIsNew || undefined}>
      {processSummary ? (
        <ProcessGroupRows summary={processSummary} segments={processSegments} shimmer={shimmerProcess} {...segmentProps} />
      ) : processSegments.map(segment => renderTimelineSegment({ segment, ...segmentProps }))}
      {finalEntry ? (
        <TimelineRow
          key={finalEntry.id}
          entry={finalEntry}
          hideDuration={processSummary?.durationMs !== undefined}
          enter={!groupIsNew && isNewEntry(finalEntry.id)}
          lastId={lastId}
          expandedTools={expandedTools}
          expandedOutputs={expandedOutputs}
          onToggleTool={onToggleTool}
          onToggleOutput={onToggleOutput}
          onForkTurn={onForkTurn}
          forkDisabled={forkDisabled}
          forkDisabledReason={forkDisabledReason}
          rendering={rendering}
        />
      ) : null}
      {changedFiles.length > 0 ? <TurnChangedFilePills files={changedFiles} openFile={rendering?.openFile} /> : null}
      {activity ? <ActivityStatus activity={activity} shimmer={shimmerStatus && !shimmerProcess} /> : null}
    </div>
  )
}, areTimelineGroupPropsEqual)

function renderTimelineSegment({
  segment,
  groupIsNew,
  lastId,
  isNewEntry,
  shimmerEntryId,
  expandedTools,
  expandedOutputs,
  onToggleTool,
  onToggleOutput,
  rendering,
}: {
  segment: TimelineSegment
  groupIsNew: boolean
  lastId: string | null
  isNewEntry: (id: string) => boolean
  shimmerEntryId?: string
  expandedTools: readonly string[]
  expandedOutputs: readonly string[]
  onToggleTool?: (id: string) => void
  onToggleOutput?: (id: string) => void
  rendering?: RenderingActions
}): ReactElement {
  return segment.kind === "tool-group" ? (
    <ToolGroupRows
      key={segment.id}
      groupId={segment.id}
      tools={segment.tools}
      shimmerEntryId={shimmerEntryId}
      enter={!groupIsNew && segment.tools.every(tool => isNewEntry(tool.id))}
      expandedTools={expandedTools}
      expandedOutputs={expandedOutputs}
      onToggleTool={onToggleTool}
      onToggleOutput={onToggleOutput}
      rendering={rendering}
    />
  ) : (
    <TimelineRow
      key={segment.entry.id}
      entry={segment.entry}
      shimmer={segment.entry.id === shimmerEntryId}
      enter={!groupIsNew && isNewEntry(segment.entry.id)}
      lastId={lastId}
      expandedTools={expandedTools}
      expandedOutputs={expandedOutputs}
      onToggleTool={onToggleTool}
      onToggleOutput={onToggleOutput}
      rendering={rendering}
    />
  )
}

/** 一轮正文前的思考与工具过程总览：执行中保持展开，开始输出最终正文或结束后自动收起为单行，可手动展开。 */
function ProcessGroupRows({
  summary,
  segments,
  shimmer,
  groupIsNew,
  lastId,
  isNewEntry,
  shimmerEntryId,
  expandedTools,
  expandedOutputs,
  onToggleTool,
  onToggleOutput,
  rendering,
}: {
  summary: ProcessSummary
  segments: readonly TimelineSegment[]
  shimmer: boolean
  groupIsNew: boolean
  lastId: string | null
  isNewEntry: (id: string) => boolean
  shimmerEntryId?: string
  expandedTools: readonly string[]
  expandedOutputs: readonly string[]
  onToggleTool?: (id: string) => void
  onToggleOutput?: (id: string) => void
  rendering?: RenderingActions
}): ReactElement {
  const forced = summary.running
  const expanded = forced || expandedTools.includes(summary.id)
  const detailsId = `${summary.id}:body`.replaceAll(":", "-")
  const completedAt = messageDate(summary.completedAtMs)
  const completed = summary.durationMs !== undefined || completedAt !== undefined
  const Icon = forced ? IconLoader2 : summary.hasThought ? IconBrain : IconTool
  const iconClass = forced ? "wb-conversation-tool-icon wb-conversation-spin" : "wb-conversation-tool-icon"
  const label = summary.durationMs !== undefined
    ? `${summary.agentName ? summary.agentName + " " : ""}用时 ${formatElapsed(summary.durationMs)}`
    : completed ? "执行过程" : summary.label
  const labelNode = (
    <span className="wb-conversation-process-label">
      {label}
      {summary.changedFilesCount > 0 ? (
        <span className="wb-conversation-process-stats">
          {` · 改 ${summary.changedFilesCount} 个文件`}
          {summary.diffAdded > 0 || summary.diffRemoved > 0 ? (
            <span className="wb-conversation-diff-count">
              {summary.diffAdded > 0 ? <span className="wb-conversation-diff-add-count">+{summary.diffAdded}</span> : null}
              {summary.diffRemoved > 0 ? <span className="wb-conversation-diff-del-count">−{summary.diffRemoved}</span> : null}
            </span>
          ) : null}
        </span>
      ) : null}
      {forced ? (
        <span
          ref={shimmer ? observeShimmer : undefined}
          className={shimmer ? "wb-conversation-process-progress wb-conversation-shimmer" : "wb-conversation-process-progress"}
        > · 正在执行</span>
      ) : null}
      {!completed && summary.failedCount > 0 ? <span className="wb-conversation-process-failures"> · 含 {summary.failedCount} 个失败</span> : null}
    </span>
  )
  const time = completedAt ? (
    <time className="wb-conversation-time wb-conversation-process-time" dateTime={completedAt.toISOString()}>
      {formatMessageTime(completedAt)}
    </time>
  ) : null
  return (
    <div className="wb-conversation-process" data-completed={completed || undefined}>
      {onToggleTool ? (
        <button
          type="button"
          className="wb-conversation-process-header"
          aria-expanded={expanded}
          aria-controls={expanded ? detailsId : undefined}
          aria-disabled={forced || undefined}
          onClick={() => { if (!forced) onToggleTool(summary.id) }}
        >
          {completed ? null : <Icon aria-hidden="true" className={iconClass} />}
          {labelNode}
          <IconChevronRight aria-hidden="true" focusable="false" className={expanded ? "wb-conversation-chevron is-expanded" : "wb-conversation-chevron"} />
          {time}
        </button>
      ) : (
        <div className="wb-conversation-process-header" tabIndex={completedAt ? 0 : undefined}>
          {completed ? null : <Icon aria-hidden="true" className={iconClass} />}
          {labelNode}
          {time}
        </div>
      )}
      <Disclosure open={expanded} className="wb-conversation-process-disclosure">
        <div id={detailsId} className="wb-conversation-process-body">
          {segments.map(segment => renderTimelineSegment({
            segment,
            groupIsNew,
            lastId,
            isNewEntry,
            shimmerEntryId,
            expandedTools,
            expandedOutputs,
            onToggleTool,
            onToggleOutput,
            rendering,
          }))}
        </div>
      </Disclosure>
    </div>
  )
}

/** 工具组头：N 个操作、失败数与运行进度；组内有工具运行时强制展开。 */
function ToolGroupRows({
  groupId,
  tools,
  shimmerEntryId,
  enter,
  expandedTools,
  expandedOutputs,
  onToggleTool,
  onToggleOutput,
  rendering,
}: {
  groupId: string
  tools: readonly ToolEntry[]
  shimmerEntryId?: string
  enter: boolean
  expandedTools: readonly string[]
  expandedOutputs: readonly string[]
  onToggleTool?: (id: string) => void
  onToggleOutput?: (id: string) => void
  rendering?: RenderingActions
}): ReactElement {
  const runningIndex = tools.findIndex(tool => tool.status === "running")
  const running = runningIndex >= 0
  const failedCount = tools.filter(tool => tool.status === "failed").length
  const forced = running
  const expanded = forced || expandedTools.includes(groupId)
  const detailsId = `${groupId}:body`.replaceAll(":", "-")
  const scroll = useScrollFade({
    enabled: expanded,
    followBottom: running,
    refreshKey: tools.length,
  })

  const label = `${tools.length} 个操作`
  return (
    <div className="wb-conversation-tool-group" data-enter={enter || undefined}>
      {onToggleTool ? (
        <button
          type="button"
          className="wb-conversation-tool-group-header"
          aria-expanded={expanded}
          aria-controls={expanded ? detailsId : undefined}
          aria-disabled={forced || undefined}
          onClick={() => { if (!forced) onToggleTool(groupId) }}
        >
          {running ? <IconLoader2 aria-hidden="true" className="wb-conversation-tool-icon wb-conversation-spin" /> : <IconTool aria-hidden="true" className="wb-conversation-tool-icon" />}
          <span className="wb-conversation-tool-group-label">
            {label}
            {running ? <span className="wb-conversation-tool-group-progress"> · 正在执行 · 第 {runningIndex + 1} 个</span> : null}
            {failedCount > 0 ? <span className="wb-conversation-tool-group-failures"> · 含 {failedCount} 个失败</span> : null}
          </span>
          <IconChevronRight aria-hidden="true" focusable="false" className={expanded ? "wb-conversation-chevron is-expanded" : "wb-conversation-chevron"} />
        </button>
      ) : (
        <div className="wb-conversation-tool-group-header">
          {running ? <IconLoader2 aria-hidden="true" className="wb-conversation-tool-icon wb-conversation-spin" /> : <IconTool aria-hidden="true" className="wb-conversation-tool-icon" />}
          <span className="wb-conversation-tool-group-label">{label}{failedCount > 0 ? <span className="wb-conversation-tool-group-failures"> · 含 {failedCount} 个失败</span> : null}</span>
        </div>
      )}
      <Disclosure open={expanded}>
        <div
          id={detailsId}
          ref={scroll.ref}
          className="wb-conversation-tool-group-body"
          data-fade-top={scroll.fadeTop || undefined}
          data-fade-bottom={scroll.fadeBottom || undefined}
        >
          {tools.map(tool => (
            <ConversationToolCard
              key={tool.id}
              tool={tool}
              shimmerRef={tool.id === shimmerEntryId ? observeShimmer : undefined}
              expanded={expandedTools.includes(tool.id)}
              outputExpanded={expandedOutputs.includes(tool.id)}
              onToggle={onToggleTool ? () => onToggleTool(tool.id) : undefined}
              onToggleOutput={onToggleOutput ? () => onToggleOutput(tool.id) : undefined}
              rendering={rendering}
            />
          ))}
        </div>
      </Disclosure>
    </div>
  )
}

function ReasoningRow({
  entry,
  shimmer,
  enter,
  expanded,
  onToggle,
  rendering,
}: {
  entry: Extract<ConversationTimelineEntry, { kind: "reasoning" }>
  shimmer: boolean
  enter: boolean
  expanded: boolean
  onToggle?: () => void
  rendering?: RenderingActions
}): ReactElement {
  const [localCollapsed, setLocalCollapsed] = useState(false)
  const open = entry.active ? !localCollapsed : expanded
  const bodyId = `${entry.id.replaceAll(":", "-")}-body`
  const scroll = useScrollFade({
    enabled: open,
    followBottom: entry.active,
    refreshKey: entry.text,
  })
  const preview = !open && !entry.active ? summarizeReasoningText(entry.text) : ""
  return (
    <div data-conversation-entry-id={entry.id} data-enter={enter || undefined} className="wb-conversation-reasoning" data-active={entry.active || undefined}>
      <button
        type="button"
        className="wb-conversation-reasoning-header"
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        onClick={() => { entry.active ? setLocalCollapsed(value => !value) : onToggle?.() }}
      >
        <span className="wb-conversation-icon-slot" aria-hidden="true">
          <IconBrain aria-hidden="true" className="wb-conversation-tool-icon" />
          <IconChevronRight aria-hidden="true" focusable="false" className={open ? "wb-conversation-chevron is-expanded" : "wb-conversation-chevron"} />
        </span>
        <span
          ref={shimmer ? observeShimmer : undefined}
          className={shimmer ? "wb-conversation-reasoning-label wb-conversation-shimmer" : "wb-conversation-reasoning-label"}
        >
          {entry.active ? "思考中" : "思考过程"}
        </span>
        {preview ? <span className="wb-conversation-reasoning-summary">{preview}</span> : null}
      </button>
      <Disclosure open={open}>
        <div id={bodyId} className="wb-conversation-reasoning-body" role={entry.active ? "status" : undefined} aria-live={entry.active ? "polite" : undefined}>
          <div
            ref={scroll.ref}
            className="wb-conversation-reasoning-scroll"
            data-fade-top={scroll.fadeTop || undefined}
            data-fade-bottom={scroll.fadeBottom || undefined}
          >
            <div className="wb-conversation-reasoning-markdown">
              <Markdown text={entry.text} actions={rendering} />
            </div>
          </div>
        </div>
      </Disclosure>
    </div>
  )
}

const TURN_CHANGED_FILES_CAP = 5

function TurnChangedFilePills({
  files,
  openFile,
}: {
  files: readonly TurnChangedFile[]
  openFile?: RenderingActions["openFile"]
}): ReactElement {
  const [showAll, setShowAll] = useState(false)
  const visibleFiles = showAll ? files : files.slice(0, TURN_CHANGED_FILES_CAP)
  const hiddenCount = files.length - TURN_CHANGED_FILES_CAP
  return (
    <div className="wb-turn-changed-files" data-selection-ignore="true" aria-label="本轮变更文件">
      {visibleFiles.map(file => {
        const fileName = file.path.split("/").at(-1) || file.path
        const stats = file.added > 0 || file.removed > 0 ? (
          <span className="wb-conversation-diff-count">
            {file.added > 0 ? <span className="wb-conversation-diff-add-count">+{file.added}</span> : null}
            {file.removed > 0 ? <span className="wb-conversation-diff-del-count">−{file.removed}</span> : null}
          </span>
        ) : null
        const content = (
          <>
            <FileTypeIcon name={fileName} size={13} />
            <span className="wb-turn-changed-file-name">{fileName}</span>
            {stats}
          </>
        )
        return openFile ? (
          <button
            key={file.path}
            type="button"
            className="wb-turn-changed-file-pill"
            title={file.path}
            onClick={() => { void Promise.resolve(openFile(file.path)).catch(() => {}) }}
          >
            {content}
          </button>
        ) : (
          <span key={file.path} className="wb-turn-changed-file-pill" title={file.path}>
            {content}
          </span>
        )
      })}
      {hiddenCount > 0 ? (
        <button
          type="button"
          className="wb-turn-changed-files-more"
          aria-expanded={showAll}
          onClick={() => setShowAll(value => !value)}
        >
          {showAll ? "收起" : `+${hiddenCount}`}
        </button>
      ) : null}
    </div>
  )
}

function UserMessageBody({
  entry,
  onResolveImagePreview,
}: {
  entry: MessageEntry
  onResolveImagePreview?: (imageId: string) => Promise<string | null>
}): ReactElement {
  const [expanded, setExpanded] = useState(false)
  const collapsible = Boolean(entry.text && shouldCollapseUserText(entry.text))
  const collapsed = collapsible && !expanded
  return (
    <>
      {entry.images?.length ? (
        <MessageImagesBar images={entry.images} onResolvePreview={onResolveImagePreview} />
      ) : null}
      {entry.attachments?.length ? (
        <div className="wb-message-attachments" data-selection-ignore="true" aria-label="附件">
          {entry.attachments.map((item, idx) => (
            <span
              key={`${item.kind}:${item.path ?? item.label}:${idx}`}
              className="wb-message-attachment-chip"
              data-kind={item.kind}
              title={item.path ?? item.label}
            >
              <span className="wb-message-attachment-icon" aria-hidden="true">
                {item.kind === "directory" ? <IconFolder size={13} /> : <FileTypeIcon name={item.label} size={13} />}
              </span>
              <span className="wb-message-attachment-label">{item.label}</span>
            </span>
          ))}
        </div>
      ) : null}
      {entry.text || !entry.attachments?.length ? (
        <div className="wb-message-user-text-wrap" data-collapsed={collapsed || undefined}>
          <AnnotatedUserMessage text={entry.text} />
        </div>
      ) : null}
      {collapsible ? (
        <button
          type="button"
          className="wb-message-user-collapse-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded(value => !value)}
        >
          {expanded ? "收起" : "展开全部"}
        </button>
      ) : null}
    </>
  )
}

type ToolEntry = Extract<ConversationTimelineEntry, { kind: "tool" }>

const TimelineRow = memo(function TimelineRow({
  entry,
  hideDuration = false,
  shimmer = false,
  enter = false,
  lastId,
  expandedTools,
  expandedOutputs,
  onToggleTool,
  onToggleOutput,
  onResolveImagePreview,
  onForkTurn,
  forkDisabled = false,
  forkDisabledReason,
  rendering,
}: {
  entry: ConversationTimelineEntry
  hideDuration?: boolean
  shimmer?: boolean
  enter?: boolean
  lastId: string | null
  expandedTools: readonly string[]
  expandedOutputs: readonly string[]
  onToggleTool?: (id: string) => void
  onToggleOutput?: (id: string) => void
  onResolveImagePreview?: (imageId: string) => Promise<string | null>
  onForkTurn?: (turnId: string) => void
  forkDisabled?: boolean
  forkDisabledReason?: string
  rendering?: RenderingActions
}): ReactElement {
  if (entry.kind === "message") {
    if (entry.role === "system") {
      return <div data-conversation-entry-id={entry.id} data-enter={enter || undefined} className="wb-conversation-system" role="status">{entry.text}</div>
    }
    const isStreaming = entry.role === "assistant" && Boolean(entry.streaming && entry.id === lastId)
    const copyText = !entry.streaming && entry.text.trim() ? rendering?.copyText : undefined
    const sentAt = entry.role === "user" ? messageDate(entry.createdAtMs) : undefined
    const duration = hideDuration ? undefined : entry.runSummary?.durationMs
    const inputTokens = entry.runSummary?.inputTokens
    const outputTokens = entry.runSummary?.outputTokens
    const cachedTokens = entry.runSummary?.cachedTokens
    const usageIncomplete = entry.runSummary?.usageIncomplete === true
    const summaryText = formatAssistantRunSummary({
      durationMs: duration,
      inputTokens,
      outputTokens,
      cachedTokens,
      usageIncomplete,
    })
    const forkTurnId = onForkTurn ? extractForkableTurnId(entry) : null
    const forkTitle = forkDisabled ? (forkDisabledReason || "当前无法执行分叉") : "从此处分叉"
    const extraActions = forkTurnId && onForkTurn ? (
      <>
        {entry.extraActions}
        <button
          type="button"
          className="wb-conversation-message-action"
          data-action="fork-turn"
          aria-label="从此处分叉"
          title={forkTitle}
          disabled={forkDisabled}
          onClick={() => { if (!forkDisabled) onForkTurn(forkTurnId) }}
        >
          <IconGitFork aria-hidden="true" />
        </button>
      </>
    ) : entry.extraActions
    return (
      <div data-conversation-entry-id={entry.id} data-enter={enter || undefined}
        className={`wb-conversation-message wb-conversation-message-${entry.role}`}
        role="group" aria-label={entry.role === "user" ? "用户消息" : "回复"}>
        <div className="wb-conversation-message-body">
          <div className="wb-conversation-message-content" data-streaming={isStreaming || undefined}>
            {entry.role === "assistant"
              ? entry.text
                ? <Markdown text={entry.text} actions={rendering} />
                : isStreaming
                  ? <span className="wb-conversation-streaming-cursor" aria-hidden="true" />
                  : null
              : <UserMessageBody entry={entry} onResolveImagePreview={onResolveImagePreview} />}
          </div>
        </div>
        {entry.ephemeral && <small className="wb-conversation-enrichment">旁路问答 · 仅本机</small>}
        {summaryText ? <small className="wb-conversation-enrichment">{summaryText}</small> : null}
        {copyText || sentAt || extraActions ? (
          <MessageActions text={entry.text} copyText={copyText} sentAt={sentAt} role={entry.role} extraActions={extraActions} />
        ) : null}
      </div>
    )
  }
  if (entry.kind === "tool") {
    return (
      <div data-conversation-entry-id={entry.id} data-enter={enter || undefined} className="wb-conversation-tool">
        <ConversationToolCard
          tool={entry}
          shimmerRef={shimmer ? observeShimmer : undefined}
          expanded={expandedTools.includes(entry.id)}
          outputExpanded={expandedOutputs.includes(entry.id)}
          onToggle={onToggleTool ? () => onToggleTool(entry.id) : undefined}
          onToggleOutput={onToggleOutput ? () => onToggleOutput(entry.id) : undefined}
          rendering={rendering}
        />
      </div>
    )
  }
  if (entry.kind === "reasoning") {
    return (
      <ReasoningRow
        entry={entry}
        shimmer={shimmer}
        enter={enter}
        expanded={expandedTools.includes(entry.id)}
        onToggle={onToggleTool ? () => onToggleTool(entry.id) : undefined}
        rendering={rendering}
      />
    )
  }
  if (entry.kind === "extension") {
    return <div data-conversation-entry-id={entry.id} data-enter={enter || undefined} className="wb-conversation-extension">{entry.content}</div>
  }
  return (
    <div data-conversation-entry-id={entry.id} data-enter={enter || undefined} className="wb-conversation-interaction-history">
      <IconCheck aria-hidden="true" className="wb-conversation-tool-icon" />
      <span className="wb-conversation-interaction-history-title">{entry.title}</span>
      <span className="wb-conversation-interaction-history-status">{entry.statusLabel}</span>
      {entry.description ? <span className="wb-conversation-interaction-history-desc">{entry.description}</span> : null}
    </div>
  )
})

function messageDate(createdAtMs: number | undefined): Date | undefined {
  if (typeof createdAtMs !== "number") return
  const date = new Date(createdAtMs)
  return Number.isFinite(date.getTime()) ? date : undefined
}

/** 按本机日历比较日期，当天只显示时分，跨天和跨年逐级补齐日期。 */
function formatMessageTime(date: Date): string {
  const today = new Date()
  const year = date.getFullYear()
  const month = date.getMonth()
  const day = date.getDate()
  const sameYear = year === today.getFullYear()
  const pad = (value: number) => String(value).padStart(2, "0")
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  if (sameYear && month === today.getMonth() && day === today.getDate()) return time
  const monthDay = `${pad(month + 1)}-${pad(day)}`
  return `${sameYear ? "" : String(year).padStart(4, "0") + "-"}${monthDay} ${time}`
}

/** 用户消息与已完成回答共用复制反馈；用户消息底栏同时展示本机时间，并允许外层注入附加操作。 */
function MessageActions({ text, copyText, sentAt, role, extraActions }: {
  text: string
  copyText?: RenderingActions["copyText"]
  sentAt?: Date
  role: "user" | "assistant"
  extraActions?: ReactNode
}): ReactElement {
  const [copied, setCopied] = useState(false)
  const [announce, setAnnounce] = useState("")
  const resetTimer = useRef<number | null>(null)
  useEffect(() => () => {
    if (resetTimer.current !== null) window.clearTimeout(resetTimer.current)
  }, [])
  const copyLabel = role === "user" ? "复制消息" : "复制回答"
  const copy = async () => {
    if (!copyText) return
    try {
      await copyText(text)
      setCopied(true)
      setAnnounce("已复制")
      if (resetTimer.current !== null) window.clearTimeout(resetTimer.current)
      resetTimer.current = window.setTimeout(() => setCopied(false), 1200)
    } catch (error) {
      setCopied(false)
      setAnnounce(error instanceof Error && error.message ? `复制失败：${error.message}` : "复制失败")
    }
  }
  return (
    <div className="wb-conversation-message-actions" data-selection-ignore="true">
      {extraActions}
      {copyText ? <button type="button" className="wb-conversation-message-copy" data-copied={copied || undefined}
        aria-label={copyLabel} title={copyLabel} onClick={() => { void copy() }}>
        {copied ? <IconCheck aria-hidden="true" /> : <IconCopy aria-hidden="true" />}
      </button> : null}
      {sentAt ? <time className="wb-conversation-time" dateTime={sentAt.toISOString()} tabIndex={copyText ? undefined : 0}>
        {formatMessageTime(sentAt)}
      </time> : null}
      <span className="sr" role="status">{announce}</span>
    </div>
  )
}

/** 计时只刷新状态行，避免每秒重复计算整个会话的内容。 */
function ActivityStatus({ activity, shimmer }: { activity?: ConversationTimelineActivity | null; shimmer: boolean }): ReactElement {
  const elapsed = useElapsed(activity?.active === true, activity?.elapsedMs)
  return (
    <div className="wb-conversation-live" aria-live="polite">
      {activity ? (
        <div className="wb-conversation-progress" role="status">
          {activity.active ? <IconLoader2 aria-hidden="true" className="wb-conversation-progress-icon wb-conversation-spin" /> : null}
          <span ref={shimmer ? observeShimmer : undefined} className={shimmer ? "wb-conversation-shimmer" : undefined}>
            {[activity.label, activity.phaseLabel, activity.elapsedMs === undefined ? undefined : `已运行 ${formatElapsed(elapsed)}`].filter(Boolean).join(" · ")}
          </span>
        </div>
      ) : null}
    </div>
  )
}

/** 只观察带扫光的标题。滚出对话或工具组的滚动区域、切到后台时暂停。 */
function observeShimmer(label: HTMLSpanElement | null): (() => void) | undefined {
  if (!label) return
  let inView = false
  const update = () => label.toggleAttribute("data-paused", !inView || document.visibilityState === "hidden")
  const observer = new IntersectionObserver(entries => {
    inView = entries.at(-1)?.isIntersecting ?? false
    update()
  })
  observer.observe(label)
  document.addEventListener("visibilitychange", update)
  update()
  return () => {
    observer.disconnect()
    document.removeEventListener("visibilitychange", update)
    label.removeAttribute("data-paused")
  }
}

/** 只按调用方给出的活动事实计时；结束后停止更新。 */
function useElapsed(active: boolean, elapsedMs: number | undefined): number {
  const base = typeof elapsedMs === "number" && Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0
  const [elapsed, setElapsed] = useState(base)
  useEffect(() => {
    setElapsed(base)
    if (!active) return
    const startedAt = Date.now() - base
    const timer = window.setInterval(() => setElapsed(Math.max(0, Date.now() - startedAt)), 1000)
    return () => window.clearInterval(timer)
  }, [active, base])
  return elapsed
}
