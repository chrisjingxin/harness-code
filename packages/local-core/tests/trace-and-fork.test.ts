import assert from "node:assert/strict"
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  computeWorkspaceTraceFingerprint,
  LocalConversationStore,
  LocalTraceService,
  TraceLogParser,
  type LocalIdentityProvider,
  type TraceLoadResult,
} from "../src/index.js"

test("TraceLogParser 严格解析 Schema v2 span.start/payload/span.end 并按 session_id 隔离", () => {
  const parser = new TraceLogParser({ targetThreadId: "thread-target", maxSpans: 3 })
  const lines = [
    "{broken json line",
    JSON.stringify({ schema_version: 1, record: "span.start", session_id: "thread-target", span_id: "legacy-1" }),
    JSON.stringify({
      schema_version: 2,
      record: "span.start",
      session_id: "thread-other",
      run_id: "run-other",
      span_id: "sp-other",
      kind: "RUN",
      name: "agent.run",
      ts_ms: 1000,
    }),
    JSON.stringify({
      schema_version: 2,
      record: "payload",
      session_id: "thread-target",
      payload_id: "pay_req_1",
      mime: "application/json",
      sha256: "abc",
      bytes: 42,
      truncated: false,
      body: { messages: [{ role: "user", content: "hello" }] },
    }),
    JSON.stringify({
      schema_version: 2,
      record: "span.start",
      session_id: "thread-target",
      run_id: "run-1",
      span_id: "sp-run",
      parent_id: null,
      kind: "RUN",
      name: "agent.run",
      ts_ms: 2000,
      attributes: { user_prompt: "hello" },
    }),
    JSON.stringify({
      schema_version: 2,
      record: "span.start",
      session_id: "thread-target",
      run_id: "run-1",
      span_id: "sp-model",
      parent_id: "sp-run",
      kind: "MODEL",
      name: "llm.chat",
      ts_ms: 2010,
      attributes: { model: "demo-model", request_payload_id: "pay_req_1" },
    }),
    JSON.stringify({
      schema_version: 2,
      record: "span.end",
      session_id: "thread-target",
      run_id: "run-1",
      span_id: "sp-model",
      status: "SUCCESS",
      ts_ms: 2150,
      attributes: { input_tokens: 120, output_tokens: 45 },
    }),
    JSON.stringify({
      schema_version: 2,
      record: "span.end",
      session_id: "thread-target",
      run_id: "run-1",
      span_id: "sp-run",
      status: "SUCCESS",
      ts_ms: 2200,
    }),
  ]
  parser.feedChunk(lines.join("\n"))
  const spans = parser.snapshot()
  assert.equal(spans.length, 2)
  assert.equal(spans[0]!.spanId, "sp-run")
  assert.equal(spans[0]!.durationMs, 200)
  assert.equal(spans[1]!.spanId, "sp-model")
  assert.equal(spans[1]!.attributes.input_tokens, 120)
  assert.ok("pay_req_1" in spans[1]!.payloads)
})

test("TraceLogParser 兼容运行器真实 Schema v2 event/parent_span_id/start_time_ms/ROOT/LLM/*_refs/error_type 格式", () => {
  const parser = new TraceLogParser({ targetThreadId: "thread-real" })
  const lines = [
    JSON.stringify({
      schema_version: 2,
      event: "trace.start",
      timestamp_ms: 5000,
      session_id: "thread-real",
      trace_id: "tr-1",
      run_id: "run-real",
      span_id: "sp-root",
      parent_span_id: null,
      name: "run",
      kind: "ROOT",
      start_time_ms: 5000,
      attributes: {},
    }),
    JSON.stringify({
      schema_version: 2,
      event: "payload",
      timestamp_ms: 5010,
      session_id: "thread-real",
      trace_id: "tr-1",
      run_id: "run-real",
      payload_id: "a1b2c3d4e5f60001",
      sha256: "a1b2c3d4e5f60001",
      bytes: 28,
      kind: "message",
      body: { role: "user", content: "hi" },
    }),
    JSON.stringify({
      schema_version: 2,
      event: "span.start",
      timestamp_ms: 5012,
      session_id: "thread-real",
      trace_id: "tr-1",
      run_id: "run-real",
      span_id: "sp-llm",
      parent_span_id: "sp-root",
      name: "llm.call",
      kind: "LLM",
      start_time_ms: 5012,
      attributes: { model: "demo", message_refs: ["a1b2c3d4e5f60001"] },
    }),
    JSON.stringify({
      schema_version: 2,
      event: "span.end",
      timestamp_ms: 5112,
      session_id: "thread-real",
      trace_id: "tr-1",
      run_id: "run-real",
      span_id: "sp-llm",
      parent_span_id: "sp-root",
      name: "llm.call",
      kind: "LLM",
      start_time_ms: 5012,
      end_time_ms: 5112,
      duration_ms: 100,
      status: "FAILED",
      error_type: "TimeoutError",
      status_message: "upstream timed out",
      attributes: { model: "demo", message_refs: ["a1b2c3d4e5f60001"] },
    }),
    JSON.stringify({
      schema_version: 2,
      event: "trace.end",
      timestamp_ms: 5200,
      session_id: "thread-real",
      trace_id: "tr-1",
      run_id: "run-real",
      span_id: "sp-root",
      parent_span_id: null,
      name: "run",
      kind: "ROOT",
      start_time_ms: 5000,
      end_time_ms: 5200,
      duration_ms: 200,
      status: "SUCCESS",
      attributes: { status: "completed", run_duration_ms: 200 },
    }),
  ]
  parser.feedChunk(lines.join("\n"))
  const spans = parser.snapshot()
  assert.equal(spans.length, 2)
  assert.equal(spans[0]!.kind, "RUN")
  assert.equal(spans[0]!.parentId, null)
  assert.equal(spans[0]!.durationMs, 200)
  assert.equal(spans[1]!.kind, "MODEL")
  assert.equal(spans[1]!.parentId, "sp-root")
  assert.equal(spans[1]!.status, "FAILED")
  assert.equal(spans[1]!.error?.type, "TimeoutError")
  assert.equal(spans[1]!.error?.message, "upstream timed out")
  assert.ok("a1b2c3d4e5f60001" in spans[1]!.payloads)
})

test("LocalTraceService 按工作区指纹加载会话轨迹并在文件增长时增量推送，超限单文件安全拒绝", async () => {
  const root = await mkdtemp(join(tmpdir(), "local-trace-svc-"))
  const traceRoot = join(root, "trace")
  const workspaceDir = join(root, "workspace")
  await Promise.all([
    mkdir(traceRoot, { recursive: true }),
    mkdir(workspaceDir, { recursive: true }),
  ])

  const accountId = "11111111111111111111111111111111"
  const identity: LocalIdentityProvider = {
    personalIdentity: () => ({ generation: 1, accountId, workspaces: [], offline: false }),
    onStateChanged: () => () => {},
  }
  const conversations = new LocalConversationStore(join(root, "convs"), "local-test")
  const created = await conversations.create(accountId, {
    workspaceId: null,
    title: "Trace Session",
    directoryPath: workspaceDir,
  })
  assert.equal(created.ok, true)
  if (!created.ok) throw new Error("create failed")
  const conversationId = created.value.conversationId
  const nativeSessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"

  const service = new LocalTraceService({
    traceRootDir: traceRoot,
    identity,
    localConversations: conversations,
    pollIntervalMs: 40,
    maxSingleFileBytes: 4096,
  })

  try {
    // 1. 未绑定 nativeSessionId 时安全返回空列表
    const unbound = await service.loadConversationTrace(conversationId)
    assert.equal(unbound.ok, true)
    if (unbound.ok) {
      assert.equal(unbound.value.nativeSessionId, null)
      assert.equal(unbound.value.spans.length, 0)
    }

    // 2. 绑定 nativeSessionId 并写入工作区指纹目录下的 Trace JSONL
    await conversations.updateBinding(accountId, conversationId, { nativeSessionId })
    const fp = await computeWorkspaceTraceFingerprint(workspaceDir)
    const wsTraceDir = join(traceRoot, fp)
    await mkdir(wsTraceDir, { recursive: true })
    const traceFile = join(wsTraceDir, "Trace-log-20261229.jsonl")
    await writeFile(
      traceFile,
      `${JSON.stringify({
        schema_version: 2,
        record: "span.start",
        session_id: nativeSessionId,
        run_id: "run-a",
        span_id: "span-1",
        kind: "RUN",
        name: "agent.run",
        ts_ms: 1000,
      })}\n`,
      "utf8",
    )

    const loaded = await service.loadConversationTrace(conversationId)
    assert.equal(loaded.ok, true)
    if (loaded.ok) {
      assert.equal(loaded.value.nativeSessionId, nativeSessionId)
      assert.equal(loaded.value.spans.length, 1)
      assert.equal(loaded.value.spans[0]!.status, "RUNNING")
    }

    // 3. 订阅增量推送，追加 span.end 后自动收到更新快照
    const pushed = new Promise<TraceLoadResult>((resolvePush, rejectPush) => {
      const timer = setTimeout(() => rejectPush(new Error("等待 trace 增量更新超时")), 2000)
      const unsub = service.subscribe(payload => {
        if (payload.conversationId === conversationId && payload.spans[0]?.status === "SUCCESS") {
          clearTimeout(timer)
          unsub()
          resolvePush(payload)
        }
      })
    })

    await appendFile(
      traceFile,
      `${JSON.stringify({
        schema_version: 2,
        record: "span.end",
        session_id: nativeSessionId,
        run_id: "run-a",
        span_id: "span-1",
        status: "SUCCESS",
        ts_ms: 1260,
      })}\n`,
      "utf8",
    )
    const updated = await pushed
    assert.equal(updated.spans[0]!.status, "SUCCESS")
    assert.equal(updated.spans[0]!.durationMs, 260)

    // 4. 超过单文件大小上限时安全拒绝并返回 PAYLOAD_TOO_LARGE
    await writeFile(join(wsTraceDir, "Trace-log-oversize.jsonl"), "x".repeat(5000), "utf8")
    const oversize = await service.loadConversationTrace(conversationId)
    assert.equal(oversize.ok, false)
    if (!oversize.ok) {
      assert.equal(oversize.error.code, "PAYLOAD_TOO_LARGE")
    }
  } finally {
    service.close()
    await rm(root, { recursive: true, force: true })
  }
})

test("LocalConversationStore.createForkedConversation 仅复制截止轮次并保持幂等与原会话隔离", async () => {
  const root = await mkdtemp(join(tmpdir(), "local-fork-store-"))
  const accountId = "22222222222222222222222222222222"
  const store = new LocalConversationStore(join(root, "convs"), "local-test")
  try {
    const src = await store.create(accountId, {
      workspaceId: null,
      title: "重构方案讨论",
      directoryPath: "/tmp/demo",
      providerId: "harness",
    })
    assert.equal(src.ok, true)
    if (!src.ok) throw new Error("create source failed")
    const sourceId = src.value.conversationId
    await store.updateBinding(accountId, sourceId, { nativeSessionId: "native-src-1" })

    const t1 = "11111111-1111-4111-8111-111111111111"
    const t2 = "22222222-2222-4222-8222-222222222222"
    await store.appendTurn(accountId, sourceId, {
      turnId: t1,
      userText: "第一轮提问",
      reply: "第一轮回答",
      status: "completed",
      runSummary: { durationMs: 500, inputTokens: 80, outputTokens: 30, backendRunId: "run-1", forkRecordId: "rec-1" },
      acceptedAtMs: 1000,
      completedAtMs: 1500,
    })
    await store.appendTurn(accountId, sourceId, {
      turnId: t2,
      userText: "第二轮提问",
      reply: "第二轮回答",
      status: "completed",
      runSummary: { durationMs: 600, inputTokens: 120, outputTokens: 50, backendRunId: "run-2", forkRecordId: "rec-2" },
      acceptedAtMs: 2000,
      completedAtMs: 2600,
    })

    const targetId = "33333333-3333-4333-8333-333333333333"
    const forked = await store.createForkedConversation(accountId, {
      sourceConversationId: sourceId,
      turnId: t1,
      targetConversationId: targetId,
      targetNativeSessionId: "native-fork-1",
      sourceNativeSessionId: "native-src-1",
      sourceRunId: "run-1",
    })
    assert.equal(forked.ok, true)
    if (!forked.ok) throw new Error(forked.error.message)
    assert.equal(forked.value.title, "重构方案讨论（分叉）")
    assert.equal(forked.value.nativeSessionId, "native-fork-1")
    assert.equal(forked.value.forkedFrom?.conversationId, sourceId)
    assert.equal(forked.value.forkedFrom?.turnId, t1)

    // 幂等重放返回同一记录
    const idempotent = await store.createForkedConversation(accountId, {
      sourceConversationId: sourceId,
      turnId: t1,
      targetConversationId: targetId,
      targetNativeSessionId: "native-fork-1",
    })
    assert.equal(idempotent.ok, true)

    // 分叉会话仅含第一轮，源会话仍完整保留两轮
    const forkedDetail = await store.get(accountId, targetId)
    const sourceDetail = await store.get(accountId, sourceId)
    assert.equal(forkedDetail.ok && forkedDetail.value.turns.length, 1)
    assert.equal(sourceDetail.ok && sourceDetail.value.turns.length, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
