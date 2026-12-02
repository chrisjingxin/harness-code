/** HC-222 停点 2：工具分组分段与一轮进行中判定的纯函数测试。 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ConversationTimeline } from "../src/ui/conversation/timeline.tsx"
import { ConversationToolCard } from "../src/ui/conversation/tool-card.tsx"
import { inferStructuredTextLanguage } from "../src/ui/conversation/tool-blocks.tsx"
import { resolveLanguage } from "../src/ui/rendering/syntax/language-catalog.ts"
import { CodeBlock } from "../src/ui/rendering/code-block.tsx"
import {
  deriveMinimapItems,
  deriveTurnChangedFiles,
  isTurnActive,
  segmentAgentEntries,
  shouldCollapseUserText,
  splitTurnProcess,
  summarizeReasoningText,
  summarizeToolDiffs,
} from "../src/ui/conversation/timeline-model.ts"
import type { ConversationTimelineEntry } from "../src/ui/index.ts"

const tool = (id: string, status: "running" | "completed" | "failed" = "completed"): ConversationTimelineEntry => ({
  kind: "tool", id, label: id, status, tone: "neutral",
})

const message = (id: string, streaming = false): ConversationTimelineEntry => ({
  kind: "message", id, role: "assistant", text: "正文", streaming,
})

const reasoning = (id: string, active = false): ConversationTimelineEntry => ({
  kind: "reasoning", id, text: "思考", active,
})

test("连续 ≥2 个工具合成组，组 id 取首个工具", () => {
  const segments = segmentAgentEntries([tool("a"), tool("b"), message("m"), tool("c"), tool("d"), tool("e")])
  assert.deepEqual(segments.map(s => s.kind), ["tool-group", "entry", "tool-group"])
  assert.equal(segments[0].kind === "tool-group" && segments[0].id, "group:a")
  assert.equal(segments[0].kind === "tool-group" && segments[0].tools.length, 2)
  assert.equal(segments[2].kind === "tool-group" && segments[2].tools.length, 3)
})

test("单个工具不分组，原样通过", () => {
  const segments = segmentAgentEntries([tool("a"), message("m"), tool("b")])
  assert.deepEqual(segments.map(s => s.kind), ["entry", "entry", "entry"])
})

test("进行中的判定覆盖推理、流式回答、运行工具与末组活动", () => {
  assert.equal(isTurnActive([reasoning("r", true)]), true)
  assert.equal(isTurnActive([message("m", true)]), true)
  assert.equal(isTurnActive([tool("t", "running")]), true)
  assert.equal(isTurnActive([tool("t")], { active: true, label: "执行中" }), true)
  assert.equal(isTurnActive([tool("t"), reasoning("r"), message("m")], { active: false, label: "x" }), false)
  assert.equal(isTurnActive([tool("t"), reasoning("r"), message("m")]), false)
})

const userMessage = (id: string, text: string, createdAtMs?: number): ConversationTimelineEntry => ({
  kind: "message", id, role: "user", text, createdAtMs,
})

test("已完成的过程用一行展示 Agent 实际名称、耗时和完成时间，正文无独立名称栏", () => {
  const now = new Date()
  const finishedAt = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 52).getTime()
  const html = renderToStaticMarkup(createElement(ConversationTimeline, {
    scope: { namespace: "test", accountId: "a", workspaceId: "w", conversationId: "c" },
    visible: true,
    contentRevision: 1,
    entries: [
      { ...userMessage("prompt", "问题", finishedAt - 60_000), author: { id: "a", displayName: "测试用户" } },
      tool("completed-tool"),
      { ...message("reply"), createdAtMs: finishedAt, runSummary: { durationMs: 15_000, agentName: "Harness Code" } },
    ],
    personal: { expandedTools: [], expandedOutputs: [], scroll: { anchorEntryId: null, offsetPx: 0, following: true, seenContentRevision: null } },
    onPersonalChange() {},
  }))
  assert.match(html, /class="wb-conversation-process-header"[^>]*aria-expanded="false"/)
  assert.match(html, /Harness Code 用时 15s/)
  assert.match(html, /class="wb-conversation-time wb-conversation-process-time"[^>]*>10:52<\/time>/)
  assert.doesNotMatch(html, /测试用户|wb-conversation-message-meta|>Agent<|15\.0 秒/)
})

test("扫光优先跟随当前步骤，步骤间回到整轮执行状态", () => {
  const render = (entries: readonly ConversationTimelineEntry[], visible = true, active = true) =>
    renderToStaticMarkup(createElement(ConversationTimeline, {
      scope: { namespace: "test", accountId: "a", workspaceId: "w", conversationId: "c" },
      visible,
      contentRevision: 1,
      entries: [reasoning("old", true), userMessage("prompt", "问题"), ...entries],
      personal: { expandedTools: [], expandedOutputs: [], scroll: { anchorEntryId: null, offsetPx: 0, following: true, seenContentRevision: null } },
      activity: { active, label: "正在回复" },
    }))
  const lit = (html: string) => [...html.matchAll(/<span class="[^"]*wb-conversation-shimmer"[^>]*>([^<]+)<\/span>/g)].map(match => match[1])
  assert.deepEqual(lit(render([])), ["正在回复"])
  assert.deepEqual(lit(render([tool("read")])), ["正在回复"])
  assert.deepEqual(lit(render([reasoning("r"), message("interim"), tool("read")])), [" · 正在执行"])
  assert.deepEqual(lit(render([reasoning("r"), tool("read", "failed")], true, false)), [])
  assert.deepEqual(lit(render([reasoning("r", true)])), ["思考中"])
  assert.deepEqual(lit(render([tool("read", "running")])), ["read"])
  assert.deepEqual(lit(render([reasoning("r", true), tool("read", "running"), tool("edit", "running")])), ["read"])
  assert.deepEqual(lit(render([tool("read", "failed"), tool("edit", "running")])), ["edit"])
  assert.deepEqual(lit(render([tool("edit"), message("reply", true)])), [])
  assert.deepEqual(lit(render([tool("edit", "running")], false)), [])
  assert.deepEqual(lit(render([
    tool("local-execution:turn:tool:read", "running"),
    userMessage("local-execution:turn:steer:request", "补充要求"),
    tool("local-execution:turn:tool:edit", "running"),
  ])), ["local-execution:turn:tool:read"])
})

test("历史回复按相邻提问时间补算耗时，未结束时不显示完成信息", () => {
  const startedAt = 1_700_000_000_000
  const entries: ConversationTimelineEntry[] = [tool("a"), { ...message("reply"), createdAtMs: startedAt + 15_000 }]
  const finished = splitTurnProcess(entries, null, startedAt).processSummary
  assert.equal(finished?.durationMs, 15_000)
  assert.equal(finished?.completedAtMs, startedAt + 15_000)
  assert.equal(finished?.agentName, undefined)
  assert.equal(splitTurnProcess(entries, { label: "正在回复", active: true }, startedAt).processSummary, null)
  assert.equal(splitTurnProcess(entries, null, startedAt + 20_000).processSummary?.durationMs, undefined)
})

test("用户消息底栏可复制，按本机日期逐级补齐时间", () => {
  const now = new Date()
  const year = now.getFullYear()
  const sameYearMonth = now.getMonth() === 1 && now.getDate() === 17 ? 2 : 1
  const today = new Date(year, now.getMonth(), now.getDate(), 10, 52)
  const otherDay = new Date(year, sameYearMonth, 17, 10, 52)
  const otherYear = new Date(year - 1, 1, 17, 10, 52)
  const html = renderToStaticMarkup(createElement(ConversationTimeline, {
    scope: { namespace: "test", accountId: "a", workspaceId: "w", conversationId: "c" },
    visible: true,
    contentRevision: 1,
    entries: [
      userMessage("today", "第一条", today.getTime()),
      userMessage("other-day", "第二条", otherDay.getTime()),
      userMessage("other-year", "第三条", otherYear.getTime()),
      userMessage("undated", "没有时间", Number.MAX_VALUE),
      message("reply"),
    ],
    personal: { expandedTools: [], expandedOutputs: [], scroll: { anchorEntryId: null, offsetPx: 0, following: true, seenContentRevision: null } },
    rendering: { copyText: async () => {} },
  }))
  assert.equal((html.match(/aria-label="复制消息"/g) ?? []).length, 4)
  assert.deepEqual([...html.matchAll(/<time[^>]*>([^<]*)<\/time>/g)].map(match => match[1]), [
    "10:52", `0${sameYearMonth + 1}-17 10:52`, `${year - 1}-02-17 10:52`,
  ])
  assert.match(html, /aria-label="复制回答"/)
})

test("锚点只取用户提问：折叠空白、跳过空提问、透传时间", () => {
  const items = deriveMinimapItems([
    userMessage("u-1", "  第一行\n\n第二行\t", 1_700_000_000_000),
    message("a-1"),
    userMessage("u-2", "   \n  "),
    tool("t-1"),
    userMessage("u-3", "没有时间的提问"),
  ])
  assert.deepEqual(items, [
    { entryId: "u-1", text: "第一行 第二行", createdAtMs: 1_700_000_000_000 },
    { entryId: "u-3", text: "没有时间的提问", createdAtMs: undefined },
  ])
})

test("splitTurnProcess：单段过程不包外层；多轮思考与工具在正文输出或结束后自动收起", () => {
  const single = splitTurnProcess([reasoning("r-1"), message("m-1")])
  assert.equal(single.processSummary, null)
  assert.equal(single.processSegments.length, 1)
  assert.equal(single.finalEntry?.id, "m-1")

  const stillRunningTool = splitTurnProcess(
    [reasoning("r-1", false), tool("t-1", "completed"), tool("t-2", "running")],
    { active: true, label: "执行中" },
  )
  assert.equal(stillRunningTool.processSummary?.id, "process:r-1")
  assert.equal(stillRunningTool.processSummary?.label, "思考过程 · 2 个操作")
  assert.equal(stillRunningTool.processSummary?.running, true)
  assert.equal(stillRunningTool.finalEntry, undefined)

  const answering = splitTurnProcess(
    [reasoning("r-1", false), tool("t-1", "completed"), tool("t-2", "failed"), reasoning("r-2", false), tool("t-3", "completed"), message("final", true)],
    { active: true, label: "正在回复" },
  )
  assert.equal(answering.processSummary?.label, "思考 2 次 · 3 个操作")
  assert.equal(answering.processSummary?.failedCount, 1)
  assert.equal(answering.processSummary?.running, false)
  assert.equal(answering.processSegments.length, 4)
  assert.equal(answering.finalEntry?.id, "final")
})

test("splitTurnProcess：末尾仅跟思考条目时不把助手最终回复吞入思考过程", () => {
  const withTrailingThought = splitTurnProcess([
    reasoning("r-1", false),
    tool("t-1", "completed"),
    message("final", false),
    reasoning("r-2", false),
  ])
  assert.equal(withTrailingThought.finalEntry?.id, "final")
  assert.equal(withTrailingThought.processSummary?.label, "思考 2 次 · 1 个操作")
  assert.equal(withTrailingThought.processSummary?.running, false)
  assert.equal(withTrailingThought.processSegments.length, 3)

  const withActiveTrailingThought = splitTurnProcess(
    [reasoning("r-1", false), tool("t-1", "completed"), message("final", false), reasoning("r-2", true)],
    { active: true, label: "执行中" },
  )
  assert.equal(withActiveTrailingThought.finalEntry?.id, "final")
  assert.equal(withActiveTrailingThought.processSummary?.running, true)

  const singleTrailingThought = splitTurnProcess([message("final", false), reasoning("r-2", false)])
  assert.equal(singleTrailingThought.finalEntry?.id, "final")
  assert.equal(singleTrailingThought.processSummary, null)
  assert.equal(singleTrailingThought.processSegments.length, 1)

  const toolAfterMessage = splitTurnProcess([
    reasoning("r-1", false),
    message("mid", false),
    tool("t-2", "completed"),
    reasoning("r-2", false),
  ])
  assert.equal(toolAfterMessage.finalEntry, undefined)
  assert.equal(toolAfterMessage.processSummary?.label, "思考 2 次 · 1 个操作")
  assert.equal(toolAfterMessage.processSegments.length, 4)
})

test("summarizeToolDiffs 与 deriveTurnChangedFiles 汇总变更文件与增删行数", () => {
  assert.equal(summarizeToolDiffs(undefined), null)
  assert.equal(summarizeToolDiffs([{ kind: "diff", path: "a.ts", rows: [{ kind: "context", text: "x" }] }]), null)
  assert.deepEqual(
    summarizeToolDiffs([
      {
        kind: "diff",
        path: "a.ts",
        rows: [
          { kind: "remove", text: "old" },
          { kind: "add", text: "new1" },
          { kind: "add", text: "new2" },
        ],
      },
    ]),
    { added: 2, removed: 1 },
  )

  const changed = deriveTurnChangedFiles([
    {
      kind: "tool",
      id: "t-1",
      label: "Edit",
      summary: "src/app.ts:12",
      status: "completed",
      tone: "write",
      detail: {
        blocks: [
          {
            kind: "diff",
            path: "src/app.ts",
            rows: [{ kind: "add", text: "line" }],
          },
        ],
      },
    },
    {
      kind: "tool",
      id: "t-2",
      label: "Edit",
      summary: "src/app.ts",
      status: "completed",
      tone: "write",
      detail: {
        blocks: [
          {
            kind: "diff",
            path: "src/app.ts",
            rows: [{ kind: "remove", text: "old" }, { kind: "add", text: "new" }],
          },
        ],
      },
    },
    {
      kind: "tool",
      id: "t-3",
      label: "Write",
      summary: "README.md",
      status: "completed",
      tone: "write",
    },
    {
      kind: "tool",
      id: "t-4",
      label: "终端命令",
      summary: "npm test",
      status: "completed",
      tone: "neutral",
    },
    {
      kind: "tool",
      id: "t-5",
      label: "Edit",
      summary: "src/failed.ts",
      status: "failed",
      tone: "write",
      detail: {
        blocks: [{ kind: "diff", path: "src/failed.ts", rows: [{ kind: "add", text: "nope" }] }],
      },
    },
  ])
  assert.deepEqual(changed, [
    { path: "src/app.ts", added: 2, removed: 1 },
    { path: "README.md", added: 0, removed: 0 },
  ])
})

test("summarizeReasoningText 剥离 Markdown 标记并限制在 160 字符内", () => {
  assert.equal(
    summarizeReasoningText("### 标题\n- 查看 `src/a.ts` 中的 **核心逻辑** 与 [说明](https://example.com) 及 `foo_bar`"),
    "标题 查看 src/a.ts 中的 核心逻辑 与 说明 及 foo_bar",
  )
  const long = "字".repeat(200)
  const preview = summarizeReasoningText(long)
  assert.equal(preview.length, 160)
  assert.equal(preview.endsWith("…"), true)
})

test("shouldCollapseUserText 按 6 行或 420 字符阈值判断是否折叠", () => {
  assert.equal(shouldCollapseUserText("1\n2\n3\n4\n5\n6"), false)
  assert.equal(shouldCollapseUserText("1\n2\n3\n4\n5\n6\n7"), true)
  assert.equal(shouldCollapseUserText("a".repeat(420)), false)
  assert.equal(shouldCollapseUserText("a".repeat(421)), true)
})

test("ProcessSummary 保留原有 label 并附带文件改动统计，过程头展示语义统计", () => {
  const entries: ConversationTimelineEntry[] = [
    reasoning("r-1"),
    {
      kind: "tool",
      id: "t-edit",
      label: "Edit",
      summary: "src/a.ts",
      status: "completed",
      tone: "write",
      detail: {
        blocks: [
          {
            kind: "diff",
            path: "src/a.ts",
            rows: [{ kind: "add", text: "a" }, { kind: "add", text: "b" }, { kind: "remove", text: "c" }],
          },
        ],
      },
    },
    message("final"),
  ]
  const split = splitTurnProcess(entries)
  assert.equal(split.processSummary?.label, "思考过程 · 1 个操作")
  assert.equal(split.processSummary?.changedFilesCount, 1)
  assert.equal(split.processSummary?.diffAdded, 2)
  assert.equal(split.processSummary?.diffRemoved, 1)

  const html = renderToStaticMarkup(createElement(ConversationTimeline, {
    scope: { namespace: "test", accountId: "a", workspaceId: "w", conversationId: "c" },
    visible: true,
    contentRevision: 1,
    entries,
    personal: { expandedTools: [], expandedOutputs: [], scroll: { anchorEntryId: null, offsetPx: 0, following: true, seenContentRevision: null } },
    onPersonalChange() {},
  }))
  assert.match(html, /class="wb-conversation-process-stats"/)
  assert.match(html, /改 1 个文件/)
  assert.match(html, /\+2/)
  assert.match(html, /−1/)
})

test("ReasoningRow 折叠时显示单行纯文本摘要，展开后按 Markdown 渲染", () => {
  const render = (expandedTools: readonly string[]) => renderToStaticMarkup(createElement(ConversationTimeline, {
    scope: { namespace: "test", accountId: "a", workspaceId: "w", conversationId: "c" },
    visible: true,
    contentRevision: 1,
    entries: [
      { kind: "reasoning", id: "r-md", text: "### 推理标题\n查看 **关键点** 和 `foo`", active: false },
      message("m-1"),
    ],
    personal: { expandedTools: [...expandedTools], expandedOutputs: [], scroll: { anchorEntryId: null, offsetPx: 0, following: true, seenContentRevision: null } },
    onPersonalChange() {},
  }))

  const collapsedHtml = render([])
  assert.match(collapsedHtml, /class="wb-conversation-icon-slot"/)
  assert.match(collapsedHtml, /class="wb-conversation-reasoning-summary">推理标题 查看 关键点 和 foo<\/span>/)
  assert.doesNotMatch(collapsedHtml, /<button[^>]*class="wb-conversation-reasoning-header"[^>]*>.*wb-conversation-chevron.*<\/button>$/)

  const expandedHtml = render(["r-md"])
  assert.doesNotMatch(expandedHtml, /class="wb-conversation-reasoning-summary"/)
  assert.match(expandedHtml, /class="wb-conversation-reasoning-scroll"/)
  assert.match(expandedHtml, /class="wb-conversation-reasoning-markdown"/)
  assert.match(expandedHtml, /<strong><span>关键点<\/span><\/strong>/)
  assert.match(expandedHtml, /<code>foo<\/code>/)
})

test("ConversationToolCard 扁平化详情、单槽位图标、diff 统计与耗时展示", () => {
  const html = renderToStaticMarkup(createElement(ConversationToolCard, {
    tool: {
      kind: "tool",
      id: "t-flat",
      label: "Edit",
      summary: "desktop/src/ui/conversation/tool-card.tsx",
      status: "completed",
      tone: "write",
      durationMs: 250,
      detail: {
        argumentsText: '{"path":"desktop/src/ui/conversation/tool-card.tsx"}',
        outputText: "updated",
        copyText: "updated",
        blocks: [
          {
            kind: "diff",
            path: "desktop/src/ui/conversation/tool-card.tsx",
            rows: [{ kind: "remove", text: "const a = 1" }, { kind: "add", text: "const a = 2" }],
          },
        ],
      },
    },
    expanded: true,
    outputExpanded: false,
    onToggle() {},
    onToggleOutput() {},
    rendering: { copyText: async () => {} },
  }))

  assert.match(html, /class="wb-conversation-icon-slot"/)
  assert.match(html, /class="wb-conversation-tool-summary-dir">desktop\/src\/ui\/conversation<\/span>/)
  assert.match(html, /class="wb-conversation-tool-summary-sep">\/<\/span>/)
  assert.match(html, /class="wb-conversation-tool-summary-name">tool-card\.tsx<\/span>/)
  assert.match(html, /class="wb-conversation-diff-count"/)
  assert.match(html, /class="wb-conversation-tool-duration">250ms<\/span>/)
  assert.match(html, /class="wb-conversation-tool-surface"/)
  assert.match(html, /wb-conversation-detail-copy-float/)
  assert.match(html, /class="wb-conversation-diff-num"[^>]*>1<\/span>/)
  assert.match(html, /class="wb-conversation-arguments"/)
  assert.doesNotMatch(html, /wb-conversation-detail-card/)
})

test("长用户消息默认折叠，本轮变更文件在无 Checkpoint 卡时显示胶囊并最多展示 5 个", () => {
  const longText = Array.from({ length: 8 }, (_, idx) => `第 ${idx + 1} 行内容`).join("\n")
  const manyEditTools: ConversationTimelineEntry[] = Array.from({ length: 6 }, (_, idx) => ({
    kind: "tool",
    id: `t-${idx}`,
    label: "Edit",
    summary: `src/file-${idx}.ts`,
    status: "completed",
    tone: "write",
    detail: {
      blocks: [{ kind: "diff", path: `src/file-${idx}.ts`, rows: [{ kind: "add", text: "x" }] }],
    },
  }))

  const html = renderToStaticMarkup(createElement(ConversationTimeline, {
    scope: { namespace: "test", accountId: "a", workspaceId: "w", conversationId: "c" },
    visible: true,
    contentRevision: 1,
    entries: [
      userMessage("u-long", longText),
      ...manyEditTools,
      message("a-final"),
    ],
    personal: { expandedTools: [], expandedOutputs: [], scroll: { anchorEntryId: null, offsetPx: 0, following: true, seenContentRevision: null } },
  }))

  assert.match(html, /class="wb-message-user-text-wrap" data-collapsed="true"/)
  assert.match(html, /class="wb-message-user-collapse-toggle"[^>]*>展开全部<\/button>/)
  assert.match(html, /class="wb-turn-changed-files"/)
  assert.equal((html.match(/class="wb-turn-changed-file-pill"/g) ?? []).length, 5)
  assert.match(html, /class="wb-turn-changed-files-more"[^>]*>\+1<\/button>/)

  const withCheckpointHtml = renderToStaticMarkup(createElement(ConversationTimeline, {
    scope: { namespace: "test", accountId: "a", workspaceId: "w", conversationId: "c" },
    visible: true,
    contentRevision: 1,
    entries: [
      userMessage("u-short", "短消息"),
      ...manyEditTools,
      message("a-final"),
      { kind: "extension", id: "turn-checkpoint:t1", coversChangedFiles: true, content: createElement("div", null, "checkpoint") },
    ],
    personal: { expandedTools: [], expandedOutputs: [], scroll: { anchorEntryId: null, offsetPx: 0, following: true, seenContentRevision: null } },
  }))

  assert.doesNotMatch(withCheckpointHtml, /wb-message-user-collapse-toggle/)
  assert.doesNotMatch(withCheckpointHtml, /wb-turn-changed-files/)
})

test("CodeBlock 非 diff 代码块渲染行号与换行切换按钮，diff 保持原有 diff 行渲染", () => {
  const codeHtml = renderToStaticMarkup(createElement(CodeBlock, {
    code: "const a = 1\nconst b = 2",
    language: "typescript",
    actions: { copyText: async () => {} },
  }))
  assert.match(codeHtml, /data-line-numbers="true"/)
  assert.equal((codeHtml.match(/class="code-block-line"/g) ?? []).length, 2)
  assert.match(codeHtml, /aria-label="自动换行"[^>]*aria-pressed="false"/)

  const diffHtml = renderToStaticMarkup(createElement(CodeBlock, {
    code: "@@ -1,1 +1,1 @@\n-old\n+new",
    language: "diff",
  }))
  assert.doesNotMatch(diffHtml, /data-line-numbers="true"/)
  assert.match(diffHtml, /class="diff-code-line diff-code-add"/)

  const untaggedJsonHtml = renderToStaticMarkup(createElement(CodeBlock, {
    code: "{\"ok\":true}",
    language: "",
  }))
  assert.match(untaggedJsonHtml, /<span class="code-block-lang">json/)
})

test("工具文本、参数以及新增语言支持按上下文进入语法高亮槽位", () => {
  assert.equal(inferStructuredTextLanguage("{\"path\":\"a.ts\"}"), "json")
  assert.equal(inferStructuredTextLanguage("const x = 1", { pathOrSummary: "src/app.ts:10-20", tone: "read" }), "typescript")
  assert.equal(inferStructuredTextLanguage("npm test", { label: "运行命令", tone: "neutral" }), "bash")
  assert.equal(inferStructuredTextLanguage("普通说明文本"), "plaintext")
  assert.equal(resolveLanguage("rs"), "rust")
  assert.equal(resolveLanguage("sql"), "sql")

  const cardHtml = renderToStaticMarkup(createElement(ConversationToolCard, {
    tool: {
      kind: "tool",
      id: "tool-raw-json",
      label: "读取配置",
      summary: "src/config.ts:1-5",
      status: "completed",
      tone: "read",
      detail: {
        argumentsText: "{\"path\":\"src/config.ts\"}",
        outputText: "export const port = 18084",
      },
    },
    expanded: true,
    outputExpanded: true,
  }))
  assert.equal((cardHtml.match(/class="wb-syntax"/g) ?? []).length, 2)
})
