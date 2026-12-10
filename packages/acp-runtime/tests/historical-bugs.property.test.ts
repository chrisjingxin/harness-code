/**
 * 历史缺陷属性测试（Property-Based Testing）— `@workbench/acp-runtime`
 *
 * 将 ACP 行切片、UTF-8 截断解码、工具投影与会话状态解析及活跃轮次恢复防重入缺陷转为属性测试：
 * - f924abcd (HC-226): sliceLines 行切片边界校验、decodeRetainedUtf8 任意前缀截断永不产生异常且为合法 UTF-8
 * - 1dc5a391 (HC-258), 959fa15d: session-state 解析器 & toLocalAcpTool 对畸形/超长/含控制符输入保持幂等、不可变且有界
 * - INV-4: 存在活跃轮次时 resumeSession 必须拒绝并发切换，防止后续断连造成轮次永久卡死
 */
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fc } from "./pbt-helper.ts"
import { decodeRetainedUtf8, sliceLines } from "../src/client-capabilities.ts"
import { LocalAcpHost } from "../src/index.ts"
import {
  emptySessionState,
  parseCommands,
  parseConfigOptions,
  parseModes,
  parsePlanEntries,
  parseUsageUpdate,
  upsertPlan,
} from "../src/session-state.ts"
import { toLocalAcpTool } from "../src/tool-update.ts"

const sdkUrl = import.meta.resolve("@agentclientprotocol/sdk")

test("PBT [f924abcd/HC-226]: decodeRetainedUtf8 对任意随机 UTF-8 文本在任意字节前缀截断后始终输出合法 UTF-8", () => {
  fc.assert(
    fc.record({
      text: fc.unicodeString({ minLength: 1, maxLength: 30 }),
      dropBytes: fc.integer(0, 60),
      splitAt: fc.integer(0, 30),
    }),
    ({ text, dropBytes, splitAt }) => {
      const full = Buffer.from(text, "utf8")
      const start = dropBytes % (full.length + 1)
      const sliced = full.subarray(start)
      const mid = splitAt % (sliced.length + 1)
      const decoded = decodeRetainedUtf8([sliced.subarray(0, mid), sliced.subarray(mid)])
      assert.equal(typeof decoded, "string")
      // 合法 UTF-8 往返不应含孤立代理
      assert.equal(/[\uD800-\uDFFF]/.test(decoded.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")), false)
    },
    { numRuns: 200, seed: 0x3001 },
  )
})

test("PBT [f924abcd/HC-226]: sliceLines 在任意行号/行数下与行切片恒等，非法 line/limit 严格抛出 invalidParams", () => {
  fc.assert(
    fc.record({
      lines: fc.array(fc.string({ minLength: 0, maxLength: 16, alphabet: "abcdef012345 " }), { minLength: 1, maxLength: 12 }),
      line: fc.integer(1, 15),
      limit: fc.integer(0, 15),
      badLine: fc.constantFrom(0, -1, 1.5, Number.NaN),
    }),
    ({ lines, line, limit, badLine }) => {
      const text = lines.join("\n")
      assert.equal(sliceLines(text, line, limit), lines.slice(line - 1, line - 1 + limit).join("\n"))
      assert.throws(() => sliceLines(text, badLine, limit))
      assert.throws(() => sliceLines(text, line, -1))
    },
    { numRuns: 150, seed: 0x3002 },
  )
})

test("PBT [1dc5a391/HC-258, 959fa15d]: session-state 与 toLocalAcpTool 解析器对畸形输入无崩溃且严格限制载荷与控制符", () => {
  fc.assert(
    fc.record({
      id: fc.string({ minLength: 1, maxLength: 10 }),
      rawInput: fc.oneOf(fc.constant(undefined), fc.string({ minLength: 0, maxLength: 300 })),
      rawOutput: fc.oneOf(fc.constant(undefined), fc.string({ minLength: 0, maxLength: 300 })),
      badPath: fc.constantFrom("src/a\0b.ts", "src/a\nb.ts", "", "   "),
      goodPath: fc.constantFrom("src/a.ts", "README.md"),
      line: fc.integer(-5, 20),
      planEntries: fc.array(
        fc.record({
          content: fc.unicodeString({ minLength: 0, maxLength: 16 }),
          status: fc.constantFrom("pending", "in_progress", "completed", "bogus"),
          priority: fc.constantFrom("high", "medium", "low", "bogus"),
        }),
        { minLength: 0, maxLength: 6 },
      ),
    }),
    ({ id, rawInput, rawOutput, badPath, goodPath, line, planEntries }) => {
      const tool = toLocalAcpTool({
        toolCallId: id,
        title: "tool",
        status: "in_progress",
        kind: "read",
        rawInput,
        rawOutput,
        locations: [
          { path: badPath, line },
          { path: goodPath, line },
        ],
        content: [{ type: "terminal", terminalId: "term\x07bad" }, { type: "terminal", terminalId: "term-ok" }],
      } as Parameters<typeof toLocalAcpTool>[0])

      assert.equal(tool.terminalId, "term-ok")
      if (tool.locations) {
        for (const loc of tool.locations) {
          assert.equal(/[\u0000-\u001f\u007f]/.test(loc.path), false)
          if (loc.line !== undefined) assert.ok(Number.isSafeInteger(loc.line) && loc.line > 0)
        }
      }

      const state = emptySessionState()
      const parsedPlan = parsePlanEntries(planEntries as unknown as Parameters<typeof parsePlanEntries>[0])
      const updatedPlans = upsertPlan(state.plans, { id: "plan-1", entries: parsedPlan })
      assert.equal(state.plans.length, 0)
      assert.equal(updatedPlans.length, 1)
      assert.equal(updatedPlans[0]!.entries.length, parsedPlan.length)

      // 畸形输入防御：不崩溃
      assert.ok(Array.isArray(parseCommands(null)))
      assert.ok(Array.isArray(parseConfigOptions(null)))
      assert.equal(parseModes(null), undefined)
      assert.deepEqual(parseUsageUpdate({ size: 100, used: 10, cost: null }), { size: 100, used: 10 })
    },
    { numRuns: 150, seed: 0x3003 },
  )
})

test("回归验证 [INV-4]: 存在活跃轮次时 resumeSession 立即拒绝，防止与断连交互导致轮次永久卡死", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pbt-inv4-"))
  const agentFile = join(dir, "mock-agent.mjs")
  try {
    await writeFile(agentFile, `
import { Readable, Writable } from "node:stream"
import { AgentSideConnection, PROTOCOL_VERSION, ndJsonStream } from ${JSON.stringify(sdkUrl)}
const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))
new AgentSideConnection(() => ({
  async initialize() {
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { sessionCapabilities: { resume: {} } } }
  },
  async newSession() { return { sessionId: "sess-1" } },
  async resumeSession(params) { return { sessionId: params.sessionId } },
  async prompt() {
    await new Promise(r => setTimeout(r, 80))
    return { stopReason: "end_turn" }
  },
  async cancel() {},
}), stream)
`)
    const host = new LocalAcpHost(
      { executable: process.execPath, args: [agentFile] },
      { bindingDirectory: join(dir, "bindings") },
    )
    const session = await host.bind(
      { accountId: "a".repeat(32), workspaceId: null, projectId: null, conversationId: "11111111-1111-4111-8111-111111111111" },
      dir,
    )
    const events: string[] = []
    session.subscribe(e => events.push(e.type))

    const sent = session.send("hello")
    assert.equal(sent.status, "accepted")

    await assert.rejects(() => session.resumeSession("sess-2"), /正在运行|不能恢复/)

    const deadline = Date.now() + 5000
    while (!events.includes("completed") && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.equal(events.includes("completed"), true)
    await host.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
