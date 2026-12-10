/**
 * 历史缺陷属性测试（Property-Based Testing）— `@workbench/workbench-ui`
 *
 * 将 Git 历史修复的渲染、执行流状态机、文本编解码与侧栏整理缺陷转化为随机生成 + 自动 Shrink 的不变量：
 * - 99361524 (HC-224), 1df3980e, 3a4ddec2, 3c7a8d30, f9e434ad: 执行流分段、迟到事件隔离与跨轮次边界连续性 (INV-1)
 * - 802947d7, 275c9a6c (HC-248): UTF-8 语法高亮 span 映射与按行切片安全降级
 * - 74e0db25 (HC-230), a1a56259 (HC-232), 39eb3d45, 6f743043: 划选注释往返、变更文件统计、推理预览截断
 * - e52bb64a (HC-257): 会话置顶/归档/目录分组严格划分不变量
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { fc } from "./pbt-helper.ts"
import {
  applyAcpExecutionEvent,
  emptyAcpExecutionView,
  extractFileAttachments,
  type AcpExecutionEvent,
} from "../src/acp/index.ts"
import {
  composeAnnotatedPrompt,
  parseAnnotatedUserMessage,
} from "../src/conversation/annotations-codec.ts"
import {
  deriveTurnChangedFiles,
  segmentAgentEntries,
  summarizeReasoningText,
} from "../src/conversation/timeline-model.ts"
import { renderSpans, sliceSpansPerLine } from "../src/rendering/index.ts"
import { PersonalPersistence } from "../src/personal/personal-persistence.ts"
import { groupSessionsByDirectory, partitionSessions } from "../src/sidebar/model.ts"
import type { ConversationTimelineEntry } from "../src/conversation/types.ts"

const VALID_SCOPES = ["comment", "keyword", "function", "variable", "string", "number", "type", "operator", "plain"] as const

function turnIdOfEntry(entryId: string): string | null {
  const m = /^local-execution:([^:]+):/.exec(entryId)
  return m ? m[1]! : null
}

test("PBT [99361524/HC-224, 1df3980e, INV-1]: 随机 ACP 事件流保持终态清理、迟到隔离与跨轮条目严格连续", () => {
  const stepArb = fc.oneOf(
    fc.record({ kind: fc.constant("thought" as const), text: fc.unicodeString({ minLength: 1, maxLength: 12 }) }),
    fc.record({ kind: fc.constant("text" as const), text: fc.unicodeString({ minLength: 1, maxLength: 12 }), msgIdx: fc.integer(0, 2) }),
    fc.record({ kind: fc.constant("tool" as const), toolNum: fc.integer(1, 3), done: fc.boolean() }),
    fc.record({ kind: fc.constant("perm" as const), reqNum: fc.integer(1, 3), clearOnly: fc.boolean() }),
    fc.record({ kind: fc.constant("perm-decision" as const), reqNum: fc.integer(1, 3), targetTurnOffset: fc.integer(0, 1) }),
    fc.record({ kind: fc.constant("context-tool" as const), toolNum: fc.integer(1, 2), targetTurnOffset: fc.integer(0, 1) }),
    fc.record({ kind: fc.constant("finish" as const), stop: fc.boolean() }),
    fc.record({ kind: fc.constant("next-turn" as const) }),
  )

  fc.assert(fc.array(stepArb, { minLength: 1, maxLength: 35 }), steps => {
    let state = emptyAcpExecutionView
    let turnNum = 1
    const turnOrder: string[] = []

    const ensureStarted = () => {
      if (state.activeTurnId === null) {
        const turnId = `T${turnNum}`
        turnNum += 1
        turnOrder.push(turnId)
        state = applyAcpExecutionEvent(state, { kind: "accepted", turnId, text: `q-${turnId}`, author: undefined })
      }
      return state.activeTurnId!
    }

    for (const s of steps) {
      if (s.kind === "next-turn") {
        if (state.activeTurnId !== null) {
          state = applyAcpExecutionEvent(state, { kind: "finished", turnId: state.activeTurnId })
        }
        ensureStarted()
        continue
      }
      const curTurn = ensureStarted()
      if (s.kind === "thought") {
        state = applyAcpExecutionEvent(state, { kind: "thought", turnId: curTurn, text: s.text })
      } else if (s.kind === "text") {
        state = applyAcpExecutionEvent(state, { kind: "assistant-text", turnId: curTurn, text: s.text, messageId: `m${s.msgIdx}` })
      } else if (s.kind === "tool") {
        state = applyAcpExecutionEvent(state, {
          kind: "tool",
          turnId: curTurn,
          tool: { id: `tool-${s.toolNum}`, title: `read f${s.toolNum}`, status: s.done ? "completed" : "in_progress" },
        })
      } else if (s.kind === "perm") {
        state = applyAcpExecutionEvent(state, {
          kind: "permission",
          turnId: curTurn,
          request: s.clearOnly
            ? null
            : { id: `p-${curTurn}-${s.reqNum}`, turnId: curTurn, title: "确认操作", options: [{ id: "allow", label: "允许", kind: "allow_once" }] },
        })
      } else if (s.kind === "perm-decision") {
        const target = turnOrder[Math.max(0, turnOrder.length - 1 - s.targetTurnOffset)] ?? curTurn
        const ev: AcpExecutionEvent = {
          kind: "permission-decision",
          turnId: target,
          requestId: `p-${target}-${s.reqNum}`,
          title: "确认操作",
          optionLabel: "已允许",
        }
        state = applyAcpExecutionEvent(state, ev)
      } else if (s.kind === "context-tool") {
        const target = turnOrder[Math.max(0, turnOrder.length - 1 - s.targetTurnOffset)] ?? curTurn
        state = applyAcpExecutionEvent(state, {
          kind: "context-tool",
          turnId: target,
          tool: { id: `ctx-${target}-${s.toolNum}`, title: "context", status: "completed" },
        })
      } else if (s.kind === "finish") {
        const finishedTurn = curTurn
        state = applyAcpExecutionEvent(state, {
          kind: "finished",
          turnId: finishedTurn,
          ...(s.stop ? { failure: "本轮已停止。" } : {}),
        })
        assert.equal(state.activeTurnId, null)
        assert.equal(state.permission, null)
        assert.equal(state.elicitation, null)
        // finished 后所有本轮流式/思考/运行中工具必已收口
        for (const e of state.entries) {
          if (turnIdOfEntry(e.id) !== finishedTurn) continue
          if (e.kind === "reasoning") assert.equal(e.active, false)
          if (e.kind === "message" && e.role === "assistant") assert.equal(Boolean(e.streaming), false)
          if (e.kind === "tool") assert.notEqual(e.status, "running")
        }
        // finished 后迟到 assistant-text / thought 不得重开本轮或改写 entries
        const snap = state
        assert.equal(applyAcpExecutionEvent(snap, { kind: "assistant-text", turnId: finishedTurn, text: "late" }), snap)
        assert.equal(applyAcpExecutionEvent(snap, { kind: "thought", turnId: finishedTurn, text: "late" }), snap)
      }
    }

    // INV-1 核心属性：所有轮次的 entries 必须按受理先后连续聚集，绝不可交错
    const seenFinishedTurns = new Set<string>()
    let prevTurn: string | null = null
    for (const e of state.entries) {
      const tid = turnIdOfEntry(e.id)
      if (!tid) continue
      if (tid !== prevTurn) {
        assert.equal(seenFinishedTurns.has(tid), false, `轮次 ${tid} 条目出现跨轮交错`)
        if (prevTurn !== null) seenFinishedTurns.add(prevTurn)
        prevTurn = tid
      }
    }
  }, { numRuns: 180, seed: 0x1001 })
})

test("PBT [99361524/HC-224]: 仅夹杂 thought 且 messageId 未变时不裂段，夹杂 tool 后必切分新正文段", () => {
  fc.assert(
    fc.record({
      part1: fc.unicodeString({ minLength: 1, maxLength: 10 }),
      thought: fc.unicodeString({ minLength: 1, maxLength: 10 }),
      part2: fc.unicodeString({ minLength: 1, maxLength: 10 }),
      withToolBetween: fc.boolean(),
    }),
    ({ part1, thought, part2, withToolBetween }) => {
      let s = applyAcpExecutionEvent(emptyAcpExecutionView, { kind: "accepted", turnId: "t1", text: "hi", author: undefined })
      s = applyAcpExecutionEvent(s, { kind: "assistant-text", turnId: "t1", text: part1, messageId: "m1" })
      s = applyAcpExecutionEvent(s, { kind: "thought", turnId: "t1", text: thought })
      if (withToolBetween) {
        s = applyAcpExecutionEvent(s, { kind: "tool", turnId: "t1", tool: { id: "x1", title: "read a.ts", status: "completed" } })
      }
      s = applyAcpExecutionEvent(s, { kind: "assistant-text", turnId: "t1", text: part2, messageId: "m1" })
      const assistantMsgs = s.entries.filter(e => e.kind === "message" && e.role === "assistant")
      if (withToolBetween) {
        assert.equal(assistantMsgs.length, 2)
      } else {
        assert.equal(assistantMsgs.length, 1)
        assert.equal(assistantMsgs[0]!.text, part1 + part2)
      }
    },
    { numRuns: 150, seed: 0x1002 },
  )
})

test("PBT [802947d7, 275c9a6c/HC-248]: renderSpans 与 sliceSpansPerLine 在任意多字节文本与合法/非法 span 下永不崩溃且文本守恒", () => {
  const spanArb = fc.record({
    startByte: fc.integer(-5, 80),
    endByte: fc.integer(-5, 80),
    scope: fc.oneOf(fc.constantFrom(...VALID_SCOPES), fc.constant("bogus-scope")),
  })

  fc.assert(
    fc.record({
      lines: fc.array(fc.unicodeString({ minLength: 0, maxLength: 16 }), { minLength: 1, maxLength: 6 }),
      rawSpans: fc.array(spanArb, { minLength: 0, maxLength: 8 }),
    }),
    ({ lines, rawSpans }) => {
      const code = lines.join("\n")
      // 1) 任意畸形 span 不抛错，非法时完整退回原字符串
      const rendered = renderSpans(code, rawSpans)
      if (typeof rendered === "string") {
        assert.equal(rendered, code)
      } else if (Array.isArray(rendered)) {
        const textOut = rendered.map(node => (typeof node === "string" ? node : String((node as { props?: { children?: unknown } }).props?.children ?? ""))).join("")
        assert.equal(textOut, code)
      }

      // 2) sliceSpansPerLine 对合法全行 span 切片后，每行 renderSpans 文本必等于原行文本
      let offset = 0
      const validLineSpans = lines.map(line => {
        const len = Buffer.byteLength(line, "utf8")
        const span = len > 0 ? { startByte: offset, endByte: offset + len, scope: "string" } : null
        offset += len + 1
        return span
      }).filter((x): x is { startByte: number; endByte: number; scope: string } => x !== null)

      const perLine = sliceSpansPerLine(lines, validLineSpans)
      assert.equal(perLine.length, lines.length)
      for (let i = 0; i < lines.length; i++) {
        const out = renderSpans(lines[i]!, perLine[i]!)
        const txt = typeof out === "string"
          ? out
          : (out as Array<string | { props?: { children?: unknown } }>)
            .map(n => (typeof n === "string" ? n : String(n.props?.children ?? ""))).join("")
        assert.equal(txt, lines[i])
      }
    },
    { numRuns: 200, seed: 0x1003 },
  )
})

test("PBT [a1a56259/HC-232, 74e0db25/HC-230]: 划选注释编解码往返恒等，普通手打文本不被误拆分", () => {
  const safeLine = fc.string({ minLength: 1, maxLength: 20, alphabet: "abcdefghijklmnopqrstuvwxyz0123456789_=" })
  fc.assert(
    fc.record({
      body: fc.oneOf(
        safeLine,
        fc.map(safeLine, s => `/review ${s}`),
      ),
      annotations: fc.array(
        fc.record({
          id: fc.constant("a1"),
          selectedText: safeLine,
          comment: fc.oneOf(fc.constant(undefined), safeLine),
          sourceLabel: fc.oneOf(fc.constant(undefined), safeLine),
        }),
        { minLength: 1, maxLength: 4 },
      ),
    }),
    ({ body, annotations }) => {
      const encoded = composeAnnotatedPrompt(body, annotations)
      const parsed = parseAnnotatedUserMessage(encoded)
      assert.ok(parsed !== null)
      assert.equal(parsed.body.trim(), body.trim())
      assert.equal(parsed.annotations.length, annotations.length)
      for (let i = 0; i < annotations.length; i++) {
        assert.equal(parsed.annotations[i]!.selectedText, annotations[i]!.selectedText)
        assert.equal(parsed.annotations[i]!.comment, annotations[i]!.comment?.trim() || undefined)
      }
    },
    { numRuns: 150, seed: 0x1004 },
  )
})

test("PBT [74e0db25/HC-230, 6f743043]: extractFileAttachments 严格拒绝路径穿越、绝对路径与 .git 引用", () => {
  fc.assert(
    fc.record({
      prefix: fc.constantFrom("", "请检查 ", "对比 "),
      bad: fc.constantFrom("../etc/passwd", "/etc/shadow", ".git/config", "a/../../b.ts", "C:\\Windows\\win.ini", "sub/.GIT/HEAD"),
      good: fc.constantFrom("src/app.ts", "packages/local-core/index.ts", "README.md"),
    }),
    ({ prefix, bad, good }) => {
      // 正文 @token 必须拒绝一切绝对路径、穿越与 .git
      const fromText = extractFileAttachments(`${prefix}@${bad} 和 @${good}`, [])
      assert.equal(fromText.includes(bad), false, `正文 @token 不应放行危险附件: ${bad}`)
      assert.equal(fromText.includes(good), true, `应提取安全相对路径: ${good}`)
      // 显式附件允许无 .. 段的绝对路径，但仍拒绝含 .. 的穿越路径或相对 .git
      if (!bad.startsWith("/") && !/^[A-Za-z]:\\/.test(bad)) {
        const fromExplicit = extractFileAttachments("", [bad, good])
        assert.equal(fromExplicit.includes(bad), false, `显式附件不应放行危险路径: ${bad}`)
      }
    },
    { numRuns: 120, seed: 0x1005 },
  )
})

test("PBT [39eb3d45, e52bb64a/HC-257]: 变更文件汇总行数守恒，侧栏分组对记录构成严格划分", () => {
  fc.assert(
    fc.record({
      diffs: fc.array(
        fc.record({
          path: fc.constantFrom("src/a.ts", "src/b.ts"),
          adds: fc.integer(0, 5),
          removes: fc.integer(0, 5),
          failed: fc.boolean(),
        }),
        { minLength: 0, maxLength: 10 },
      ),
      sessions: fc.array(
        fc.record({
          conversationId: fc.string({ minLength: 4, maxLength: 10, alphabet: "0123456789abcdef" }),
          pinnedAtMs: fc.oneOf(fc.constant(undefined), fc.integer(1, 1000)),
          archivedAtMs: fc.oneOf(fc.constant(undefined), fc.integer(1, 1000)),
          directoryPath: fc.oneOf(fc.constant(null), fc.constantFrom("/repo/a", "/repo/b")),
          updatedAtMs: fc.integer(1, 1000),
        }),
        { minLength: 0, maxLength: 16 },
      ),
    }),
    ({ diffs, sessions }) => {
      // 1) 变更文件汇总：成功工具的增删行数必精确守恒，失败工具不计入
      const entries: ConversationTimelineEntry[] = diffs.map((d, i) => ({
        kind: "tool",
        id: `t-${i}`,
        label: "edit",
        tone: "write",
        status: d.failed ? "failed" : "completed",
        detail: {
          blocks: [{
            kind: "diff",
            path: d.path,
            rows: [
              ...Array.from({ length: d.adds }, () => ({ kind: "add" as const, text: "+" })),
              ...Array.from({ length: d.removes }, () => ({ kind: "remove" as const, text: "-" })),
            ],
          }],
        },
      }))
      const expectedAdded = diffs.filter(d => !d.failed).reduce((s, d) => s + d.adds, 0)
      const expectedRemoved = diffs.filter(d => !d.failed).reduce((s, d) => s + d.removes, 0)
      const changed = deriveTurnChangedFiles(entries)
      assert.equal(changed.reduce((s, f) => s + f.added, 0), expectedAdded)
      assert.equal(changed.reduce((s, f) => s + f.removed, 0), expectedRemoved)

      // 2) segmentAgentEntries：不丢失任何条目 id
      const segs = segmentAgentEntries(entries)
      const flatIds = segs.flatMap(s => (s.kind === "entry" ? [s.entry.id] : s.tools.map(t => t.id)))
      assert.deepEqual(new Set(flatIds), new Set(entries.map(e => e.id)))

      // 3) summarizeReasoningText 永不超出 160 字符
      assert.ok(summarizeReasoningText("# title\n- [x](http://a)\n" + "字".repeat(300)).length <= 160)

      // 4) partitionSessions + groupSessionsByDirectory 不重不漏，归档优先于置顶
      const unique = [...new Map(sessions.map(s => [s.conversationId, s])).values()]
      const part = partitionSessions(unique)
      const groups = groupSessionsByDirectory(part.sessions)
      const groupedCount = groups.reduce((s, g) => s + g.records.length, 0)
      assert.equal(part.pinned.length + part.archived.length + groupedCount, unique.length)
      for (const p of part.pinned) assert.equal(p.archivedAtMs, undefined)
    },
    { numRuns: 150, seed: 0x1006 },
  )
})

test("回归 [F-02]: 带 diffs 且无 output 的工具事件复用 diffBlocks 生成一致 copyText", () => {
  let state = applyAcpExecutionEvent(emptyAcpExecutionView, {
    kind: "accepted",
    turnId: "t-diff",
    text: "diff check",
    author: undefined,
  })
  state = applyAcpExecutionEvent(state, {
    kind: "tool",
    turnId: "t-diff",
    tool: {
      id: "tool-diff-1",
      title: "edit src/app.ts",
      status: "completed",
      diffs: [{ path: "src/app.ts", oldText: "const a = 1\nconst b = 2", newText: "const a = 1\nconst b = 3\nconst c = 4" }],
    },
  })
  const toolEntry = state.entries.find(e => e.kind === "tool")
  assert.ok(toolEntry && toolEntry.kind === "tool")
  assert.equal(toolEntry.detail?.blocks?.length, 1)
  assert.equal(toolEntry.detail?.blocks?.[0]?.kind, "diff")
  assert.equal(
    toolEntry.detail?.copyText,
    "--- a/src/app.ts\n+++ b/src/app.ts\n const a = 1\n-const b = 2\n+const b = 3\n+const c = 4",
  )
})

test("回归 [TS-01]: PersonalPersistence 连续高频保存合并为单次写入，reset 后取消挂起保存", async () => {
  const saves: Array<{ revision: number; draftText: string }> = []
  const host = {
    load: async () => ({
      ok: true as const,
      value: {
        revision: 0,
        data: {
          scroll: { anchorEntryId: null, offsetPx: 0, following: true, seenContentRevision: null },
          expandedTools: [],
          expandedOutputs: [],
          draft: { text: "", selectionStart: 0, selectionEnd: 0, revision: 0, referenceIds: [], attachmentIds: [] },
          localDirectoryPath: null,
          syncCache: null,
        },
      },
    }),
    save: async (_key: unknown, revision: number, value: unknown) => {
      saves.push({ revision, draftText: (value as { draft: { text: string } }).draft.text })
      return { ok: true as const, value: null }
    },
    renameConversation: async () => ({ ok: true as const, value: "t" }),
  }
  const persistence = new PersonalPersistence(host as unknown as ConstructorParameters<typeof PersonalPersistence>[0], () => {})
  const key = {
    kind: "conversation" as const,
    accountId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    workspaceId: null,
    projectId: null,
    conversationId: "22222222-2222-4222-8222-222222222222",
  }
  assert.equal((await persistence.load(key)).ok, true)

  for (let i = 1; i <= 100; i += 1) {
    persistence.save(key, {
      scroll: { anchorEntryId: null, offsetPx: i, following: true, seenContentRevision: i },
      expandedTools: [],
      expandedOutputs: [],
      draft: { text: `text-${i}`, selectionStart: 0, selectionEnd: 0, revision: i, referenceIds: [], attachmentIds: [] },
      localDirectoryPath: null,
      syncCache: null,
    })
  }
  assert.equal(saves.length, 0)
  assert.equal(await persistence.flush(), true)
  assert.equal(saves.length, 1)
  assert.deepEqual(saves[0], { revision: 100, draftText: "text-100" })

  persistence.save(key, {
    scroll: { anchorEntryId: null, offsetPx: 0, following: true, seenContentRevision: null },
    expandedTools: [],
    expandedOutputs: [],
    draft: { text: "stale", selectionStart: 0, selectionEnd: 0, revision: 101, referenceIds: [], attachmentIds: [] },
    localDirectoryPath: null,
    syncCache: null,
  })
  persistence.reset()
  assert.equal(await persistence.flush(), true)
  assert.equal(saves.length, 1)
})
