import assert from "node:assert/strict"
import { createServer } from "node:http"
import { appendFile, chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { AcpAgentList } from "@workbench/acp-runtime/types"
import { computeWorkspaceTraceFingerprint } from "@workbench/local-core"
import {
  decodePersonalRpcJson,
  encodePersonalRpcJson,
  type DraftImage,
  type FsBrowseResult,
  type ImagePreviewData,
  type LocalConversationDetail,
  type LocalConversationRecord,
  type LocalExecutionReceipt,
  type LocalExecutionPreparation,
  type LocalResult,
  type PersonalAccountProfile,
  type PersonalAuthState,
  type PersonalServerEvent,
  type ProjectReadResponse,
  type RuntimeInspectionSnapshot,
  type TraceLoadResult,
} from "@workbench/local-core/contracts"
import { createWebRpcTransport } from "../src/client/web-transport.ts"
import { defaultClientDistDir, startWebServer } from "../src/server/http-server.ts"
import { openBrowser, resolveInstalledServiceOrigin } from "../src/server/cli.ts"

const PNG_1X1 = new Uint8Array(
  Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"),
)

async function rpc<T>(
  baseUrl: string,
  cookie: string,
  method: string,
  params?: unknown,
): Promise<LocalResult<T>> {
  const response = await fetch(`${baseUrl}/api/rpc`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-workbench-rpc": "1",
      cookie,
    },
    body: JSON.stringify(encodePersonalRpcJson({ method, params })),
  })
  assert.equal(response.status, 200)
  return decodePersonalRpcJson(await response.json()) as LocalResult<T>
}

test("startWebServer 完整覆盖令牌鉴权、企业登录、目录浏览与授权、Harness 默认代理、SSE 事件与目录锁释放", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "wb-web-server-test-"))
  const dataDir = join(tempRoot, "data")
  const repoDir = join(tempRoot, "sample-repo")
  await mkdir(repoDir, { recursive: true })
  await writeFile(join(repoDir, "README.md"), "# Harness Personal Web\n", "utf8")

  const server = await startWebServer({ port: 0, dataDir })
  try {
    // 1. /api/health 返回运行状态与默认 Harness Agent
    const healthRes = await fetch(`${server.url}/api/health`)
    assert.equal(healthRes.status, 200)
    const health = (await healthRes.json()) as { ok: boolean; mode: string; defaultProvider: string }
    assert.deepEqual(health, { ok: true, mode: "personal-web", defaultProvider: "harness" })

    // 2. 缺失 X-Workbench-RPC 头、跨端口 Origin 或未认证 Cookie 均拒绝访问
    const missingHeaderRes = await fetch(`${server.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "auth.getState" }),
    })
    assert.equal(missingHeaderRes.status, 403)

    const crossPortOriginRes = await fetch(`${server.url}/api/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-workbench-rpc": "1",
        origin: "http://127.0.0.1:9999",
      },
      body: JSON.stringify({ method: "auth.getState" }),
    })
    assert.equal(crossPortOriginRes.status, 403)

    const unauthRes = await fetch(`${server.url}/api/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-workbench-rpc": "1",
        origin: server.url,
      },
      body: JSON.stringify({ method: "auth.getState" }),
    })
    assert.equal(unauthRes.status, 401)

    // 3. GET /?token=<token> 换取 HttpOnly SameSite=Strict Cookie 并 302 跳转
    const bootstrapRes = await fetch(server.bootstrapUrl, { redirect: "manual" })
    assert.equal(bootstrapRes.status, 302)
    assert.equal(bootstrapRes.headers.get("location"), "/")
    const setCookie = bootstrapRes.headers.get("set-cookie") ?? ""
    assert.match(setCookie, /wb_personal_session=/)
    assert.match(setCookie, /HttpOnly/i)
    assert.match(setCookie, /SameSite=Strict/i)
    const cookie = setCookie.split(";")[0]!

    // 4. 列出内置企业开发账号并登录
    const demos = await rpc<{ users: readonly PersonalAccountProfile[] }>(server.url, cookie, "auth.listDemoUsers")
    assert.equal(demos.ok, true)
    if (!demos.ok) throw new Error(demos.error.message)
    assert.ok(demos.value.users.length >= 1)

    const login = await rpc<PersonalAccountProfile>(server.url, cookie, "auth.signIn", {
      userNo: demos.value.users[0]!.userNo,
    })
    assert.equal(login.ok, true)
    if (!login.ok) throw new Error(login.error.message)
    assert.match(login.value.id, /^[0-9a-f]{32}$/)

    // 5. fsBrowser.list 浏览临时工作区目录
    const browse = await rpc<FsBrowseResult>(server.url, cookie, "fsBrowser.list", {
      path: repoDir,
      mode: "all",
    })
    assert.equal(browse.ok, true)
    if (!browse.ok) throw new Error(browse.error.message)
    assert.ok(browse.value.entries.some(item => item.name === "README.md"))

    // 6. 建立 SSE /api/events 监听，确保连接建立后再创建会话并接收 localConversations:changed
    const abortController = new AbortController()
    const sseRes = await fetch(`${server.url}/api/events`, {
      headers: { cookie },
      signal: abortController.signal,
    })
    assert.equal(sseRes.status, 200)
    const ssePromise = (async () => {
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        if (buffer.includes("localConversations:changed")) {
          return buffer
        }
      }
      return buffer
    })()

    // 7. 授权工作目录并创建个人会话 -> bindDirectory -> readDirectory
    const granted = await rpc<string>(server.url, cookie, "localExecution.authorizeDirectory", { path: repoDir })
    assert.equal(granted.ok, true, granted.ok ? "" : JSON.stringify(granted.error))

    const created = await rpc<LocalConversationRecord>(server.url, cookie, "localConversations.create", {
      input: { workspaceId: null, title: "Web Smoke Task", directoryPath: granted.ok ? granted.value : repoDir },
    })
    assert.equal(created.ok, true, created.ok ? "" : JSON.stringify(created.error))
    if (!created.ok) throw new Error(created.error.message)

    const sseOutput = await Promise.race([
      ssePromise,
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error("等待 SSE localConversations:changed 超时")), 3000)),
    ])
    abortController.abort()
    assert.match(sseOutput, /localConversations:changed/)

    const bound = await rpc<{ directoryPath: string; isGitRepository: boolean }>(
      server.url,
      cookie,
      "localDirectory.bindDirectory",
      {
        workspaceId: null,
        projectId: null,
        conversationKey: created.value.conversationId,
        directoryPath: repoDir,
      },
    )
    assert.equal(bound.ok, true, bound.ok ? "" : JSON.stringify(bound.error))

    const readReadme = await rpc<ProjectReadResponse>(
      server.url,
      cookie,
      "localDirectory.readDirectory",
      {
        workspaceId: null,
        projectId: null,
        conversationKey: created.value.conversationId,
        action: { kind: "readPreview", path: "README.md" },
      },
    )
    assert.equal(readReadme.ok, true, readReadme.ok ? "" : JSON.stringify(readReadme.error))
    if (!readReadme.ok || readReadme.value.kind !== "readPreview") throw new Error("readPreview failed")
    assert.match(readReadme.value.value.content, /Harness Personal Web/)

    // 8. Harness Code 默认出现在 Provider 列表中
    const providers = await rpc<AcpAgentList>(server.url, cookie, "localExecution.listProviders")
    assert.equal(providers.ok, true, providers.ok ? "" : JSON.stringify(providers.error))
    if (!providers.ok) throw new Error(providers.error.message)
    assert.ok(providers.value.providers.some(p => p.id === "harness"))

    // 9. Uint8Array 经 HTTP JSON 无损往返 (stageImage + readImage) 与未知方法拒绝
    const scope = {
      accountId: login.value.id,
      workspaceId: null,
      projectId: null,
      conversationId: created.value.conversationId,
    }
    const staged = await rpc<DraftImage>(server.url, cookie, "localExecution.stageImage", {
      scope,
      input: { name: "pixel.png", mimeType: "image/png", bytes: PNG_1X1 },
    })
    assert.equal(staged.ok, true, staged.ok ? "" : JSON.stringify(staged.error))
    if (staged.ok) {
      const previewImg = await rpc<ImagePreviewData>(server.url, cookie, "localExecution.readImage", {
        scope,
        imageId: staged.value.id,
      })
      assert.equal(previewImg.ok, true, previewImg.ok ? "" : JSON.stringify(previewImg.error))
      if (previewImg.ok) {
        assert.ok(previewImg.value.bytes instanceof Uint8Array)
        assert.deepEqual(previewImg.value.bytes, PNG_1X1)
      }
    }

    const unknownMethod = await rpc<unknown>(server.url, cookie, "unknown.method")
    assert.equal(unknownMethod.ok, false)
    if (!unknownMethod.ok) assert.equal(unknownMethod.error.code, "INVALID_REQUEST")

    // 验证创建/修改会话不会重复广播同一 localConversations:changed 事件
    const matches = sseOutput.match(new RegExp(created.value.conversationId, "g")) ?? []
    assert.equal(matches.length, 1)
  } finally {
    await server.close()
  }

  // 9. close() 释放数据目录锁，允许立即再次启动同目录服务
  const reopened = await startWebServer({ port: 0, dataDir })
  await reopened.close()
  await rm(tempRoot, { recursive: true, force: true })
})

test("defaultClientDistDir 与 resolveInstalledServiceOrigin 支持单文件与已安装目录布局", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-web-layout-test-"))
  try {
    // 1) 单文件打包布局：server.mjs + client/index.html
    const bundleWebDir = join(root, "install", "web")
    await mkdir(join(bundleWebDir, "client"), { recursive: true })
    await writeFile(join(bundleWebDir, "client", "index.html"), "<!doctype html>\n", "utf8")
    assert.equal(defaultClientDistDir(bundleWebDir), join(bundleWebDir, "client"))

    // 2) tsc 构建布局：dist/server/*.js + dist/client/index.html
    const tscServerDir = join(root, "tsc", "dist", "server")
    const tscClientDir = join(root, "tsc", "dist", "client")
    await Promise.all([
      mkdir(tscServerDir, { recursive: true }),
      mkdir(tscClientDir, { recursive: true }),
    ])
    await writeFile(join(tscClientDir, "index.html"), "<!doctype html>\n", "utf8")
    assert.equal(defaultClientDistDir(tscServerDir), tscClientDir)

    // 3) config.json 解析优先级：WORKBENCH_WEB_CONFIG_PATH -> ../config.json -> ~/.harness-workbench/config.json
    const installRoot = join(root, "install")
    await writeFile(
      join(installRoot, "config.json"),
      JSON.stringify({ serviceOrigin: "https://intranet.example.com/" }),
      "utf8",
    )
    assert.equal(resolveInstalledServiceOrigin({ HOME: join(root, "empty-home") }, bundleWebDir), "https://intranet.example.com")

    const customCfg = join(root, "custom-config.json")
    await writeFile(customCfg, JSON.stringify({ serviceOrigin: "http://127.0.0.1:18084/" }), "utf8")
    assert.equal(
      resolveInstalledServiceOrigin({ HOME: join(root, "empty-home"), WORKBENCH_WEB_CONFIG_PATH: customCfg }, bundleWebDir),
      "http://127.0.0.1:18084",
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("openBrowser 在命令不存在时不触发未捕获 ChildProcess error 崩溃", async () => {
  openBrowser("http://127.0.0.1:4319", "__wb_nonexistent_browser_cmd__")
  await new Promise(resolveWait => setTimeout(resolveWait, 150))
})

test("纯本地免登直进、serviceOrigin 企业登录保留、Trace 路由/SSE、inspectRuntime 与 forkFromTurn 全链路贯通", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "wb-web-full-e2e-"))
  const localDataDir = join(tempRoot, "local-data")
  const enterpriseDataDir = join(tempRoot, "enterprise-data")
  const harnessHome = join(tempRoot, "harness-home")
  const repoDir = join(tempRoot, "workspace-repo")
  const stubBundleDir = join(tempRoot, "stub-bundle")
  const stubBinDir = join(stubBundleDir, "bin")
  await Promise.all([
    mkdir(repoDir, { recursive: true }),
    mkdir(join(harnessHome, "trace"), { recursive: true }),
    mkdir(stubBinDir, { recursive: true }),
  ])
  await writeFile(join(repoDir, "app.ts"), "export const answer = 42\n", "utf8")

  // 构造支持 _harnessCode/inspect、session/prompt 用量与 _harnessCode/fork 的轻量 ACP 桩代理
  const sdkUrl = import.meta.resolve("@agentclientprotocol/sdk")
  const stubAgentMjs = join(stubBundleDir, "stub-harness-acp.mjs")
  await writeFile(
    stubAgentMjs,
    `import { Readable, Writable } from "node:stream"
import { AgentSideConnection, PROTOCOL_VERSION, ndJsonStream } from ${JSON.stringify(sdkUrl)}

let seq = 0
const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))
new AgentSideConnection(connection => ({
  async initialize() {
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "harness-stub", version: "0.2.0" },
      agentCapabilities: {
        loadSession: true,
        _meta: {
          harnessCode: {
            version: 1,
            capabilities: ["runSummary", "inspect", "fork"],
          },
        },
      },
    }
  },
  async newSession() {
    seq += 1
    return { sessionId: \`11111111-2222-4333-8444-\${String(seq).padStart(12, "0")}\` }
  },
  async loadSession(params) {
    return { sessionId: params.sessionId }
  },
  async authenticate() { return {} },
  async prompt(params) {
    await connection.sessionUpdate({
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Stub reply ok." } },
    })
    return {
      stopReason: "end_turn",
      _meta: {
        harnessCode: {
          run: {
            run_id: "run-stub-1",
            fork_record_id: "rec-stub-1",
            duration_ms: 120,
            context: {
              workflow: "build",
              usage_detail: {
                input_tokens: 210,
                output_tokens: 65,
                cached_read_tokens: 40,
                input_complete: true,
                output_complete: true,
              },
            },
          },
        },
      },
    }
  },
  async cancel() {},
  async extMethod(method, params) {
    if (method === "_harnessCode/inspect") {
      return {
        models: {
          available: true,
          default_profile_id: "default",
          profiles: [
            {
              profile_id: "default",
              provider_label: "StubProvider",
              model: "stub-model-v1",
              context_window_tokens: 128000,
              is_default: true,
              available: true,
              capabilities: ["tools"],
            },
          ],
        },
        mcp: {
          servers: [{ name: "local-mcp", transport: "stdio", status: "connected", tool_names: ["ping"], tool_count: 1 }],
          total_tools: 1,
          diagnostics: [],
        },
        skills: {
          snapshot: { id: "sk-1", count: 1 },
          skills: [{ id: "audit", name: "audit", description: "审计技能", source: "builtin", enabled: true, user_invocable: true }],
          diagnostics: [],
        },
        agents: {
          snapshot_id: "ag-1",
          agents: [{ id: "researcher", name: "researcher", description: "研究子代理", source: "builtin", readonly: true }],
          diagnostics: [],
        },
        status: {
          agent_version: "0.2.0",
          workspace: ${JSON.stringify(repoDir)},
          default_approval_mode: "default",
          echo_mode: false,
          config_paths: [],
          capabilities: ["runSummary", "inspect", "fork"],
          diagnostics: { level: "info" },
        },
        session: {
          session_id: params?.sessionId ?? null,
          selected_model_id: "default",
          approval_mode: "default",
          workflow: "build",
          busy: false,
        },
      }
    }
    if (method === "_harnessCode/fork") {
      return {
        sessionId: params.targetSessionId,
        created: true,
        sourceSessionId: params.sourceSessionId,
        sourceRunId: params.sourceRunId ?? "run-stub-1",
        sourceRecordId: params.sourceRecordId ?? "rec-stub-1",
      }
    }
    throw new Error("unknown ext method: " + method)
  },
}), stream)
`,
    "utf8",
  )

  const stubLauncher = join(stubBinDir, process.platform === "win32" ? "harness-agent.exe" : "harness-agent")
  await writeFile(stubLauncher, `#!/bin/sh\nexec "${process.execPath}" "${stubAgentMjs}" "$@"\n`, "utf8")
  if (process.platform !== "win32") await chmod(stubLauncher, 0o755)

  // 1) 纯本地免登录模式：无需 auth.signIn，启动直进 signedIn + standaloneLocal: true
  const localServer = await startWebServer({
    port: 0,
    dataDir: localDataDir,
    env: {
      ...process.env,
      WORKBENCH_SERVICE_ORIGIN: "",
      HARNESS_HOME: harnessHome,
      HARNESS_BUNDLED_AGENT_DIR: stubBundleDir,
    },
  })

  try {
    const bootRes = await fetch(localServer.bootstrapUrl, { redirect: "manual" })
    assert.equal(bootRes.status, 302)
    const cookie = (bootRes.headers.get("set-cookie") ?? "").split(";")[0]!

    const initialAuth = await rpc<PersonalAuthState>(localServer.url, cookie, "auth.getState")
    assert.equal(initialAuth.ok, true)
    if (!initialAuth.ok || initialAuth.value.status !== "signedIn") {
      throw new Error("纯本地模式未自动处于 signedIn")
    }
    assert.equal(initialAuth.value.standaloneLocal, true)
    assert.equal(initialAuth.value.user.userNo, "local")
    const accountId = initialAuth.value.user.id

    // 2) inspectRuntime 通过 /api/rpc 拉取五合一运行态快照
    const inspected = await rpc<RuntimeInspectionSnapshot>(localServer.url, cookie, "localExecution.inspectRuntime")
    assert.equal(inspected.ok, true, inspected.ok ? "" : JSON.stringify(inspected.error))
    if (!inspected.ok) throw new Error(inspected.error.message)
    assert.equal(inspected.value.extensionSupported, true)
    assert.equal(inspected.value.models.profiles[0]?.model, "stub-model-v1")
    assert.equal(inspected.value.mcp.servers[0]?.name, "local-mcp")
    assert.equal(inspected.value.skills.skills[0]?.name, "audit")
    assert.equal(inspected.value.agents.agents[0]?.name, "researcher")

    // 3) 授权目录 -> 创建会话 -> prepare -> send 一轮并等待定稿落盘 -> forkFromTurn 分叉出独立新会话
    const authDir = await rpc<string>(localServer.url, cookie, "localExecution.authorizeDirectory", { path: repoDir })
    assert.equal(authDir.ok, true)
    const convRes = await rpc<LocalConversationRecord>(localServer.url, cookie, "localConversations.create", {
      input: { workspaceId: null, title: "原始调试会话", directoryPath: repoDir, providerId: "harness" },
    })
    assert.equal(convRes.ok, true)
    if (!convRes.ok) throw new Error("create conv failed")
    const sourceConvId = convRes.value.conversationId
    const scope = { accountId, workspaceId: null, projectId: null, conversationId: sourceConvId }

    const prepRes = await fetch(`${localServer.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-workbench-rpc": "1", cookie },
      body: JSON.stringify(encodePersonalRpcJson({
        method: "localExecution.prepare",
        params: { scope, directory: repoDir, providerId: "harness" },
      })),
    })
    const prep = decodePersonalRpcJson(await prepRes.json()) as LocalExecutionPreparation
    assert.equal(prep.ok, true, prep.ok ? "" : JSON.stringify(prep.error))
    if (!prep.ok) throw new Error(prep.error.message)

    const sendRes = await rpc<LocalExecutionReceipt>(localServer.url, cookie, "localExecution.send", {
      scope,
      bindingId: prep.value.bindingId,
      requestId: "aaaaaaaa-1111-4111-8111-111111111111",
      text: "请输出测试回复",
    })
    assert.equal(sendRes.ok, true)
    if (!sendRes.ok || sendRes.value.status !== "accepted") {
      throw new Error("send rejected")
    }
    const completedTurnId = sendRes.value.turnId

    // 等待该轮落盘进 LocalConversationStore
    let detail: LocalConversationDetail | null = null
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const detailRes = await rpc<LocalConversationDetail>(localServer.url, cookie, "localConversations.get", {
        conversationId: sourceConvId,
      })
      if (detailRes.ok && detailRes.value.turns.some(t => t.turnId === completedTurnId)) {
        detail = detailRes.value
        break
      }
      await new Promise(r => setTimeout(r, 50))
    }
    assert.ok(detail, "期望已完成轮次落盘")
    assert.equal(detail.turns[0]?.runSummary?.inputTokens, 210)
    assert.equal(detail.turns[0]?.runSummary?.outputTokens, 65)
    assert.equal(detail.turns[0]?.runSummary?.forkRecordId, "rec-stub-1")
    const sourceNativeId = detail.record.nativeSessionId
    assert.ok(sourceNativeId)

    const targetConvId = "bbbbbbbb-2222-4222-8222-222222222222"
    const forkedRes = await rpc<LocalConversationRecord>(localServer.url, cookie, "localConversations.forkFromTurn", {
      input: {
        sourceConversationId: sourceConvId,
        turnId: completedTurnId,
        targetConversationId: targetConvId,
      },
    })
    assert.equal(forkedRes.ok, true, forkedRes.ok ? "" : JSON.stringify(forkedRes.error))
    if (!forkedRes.ok) throw new Error(forkedRes.error.message)
    assert.equal(forkedRes.value.conversationId, targetConvId)
    assert.equal(forkedRes.value.title, "原始调试会话（分叉）")
    assert.ok(forkedRes.value.nativeSessionId && forkedRes.value.nativeSessionId !== sourceNativeId)

    const forkedDetail = await rpc<LocalConversationDetail>(localServer.url, cookie, "localConversations.get", {
      conversationId: targetConvId,
    })
    assert.equal(forkedDetail.ok && forkedDetail.value.turns.length, 1)

    // 4) Trace 路由加载与 SSE trace:updated 增量推送
    const fp = await computeWorkspaceTraceFingerprint(repoDir)
    const wsTraceDir = join(harnessHome, "trace", fp)
    await mkdir(wsTraceDir, { recursive: true })
    const traceLogPath = join(wsTraceDir, "Trace-log-e2e.jsonl")
    await writeFile(
      traceLogPath,
      `${JSON.stringify({
        schema_version: 2,
        record: "span.start",
        session_id: sourceNativeId,
        run_id: "run-stub-1",
        span_id: "sp-root",
        kind: "RUN",
        name: "agent.run",
        ts_ms: 5000,
      })}\n`,
      "utf8",
    )

    const initialTrace = await rpc<TraceLoadResult>(localServer.url, cookie, "trace.load", {
      conversationId: sourceConvId,
    })
    assert.equal(initialTrace.ok, true)
    if (!initialTrace.ok) throw new Error(initialTrace.error.message)
    assert.equal(initialTrace.value.spans.length, 1)

    const sseAbort = new AbortController()
    const sseRes = await fetch(`${localServer.url}/api/events`, {
      headers: { cookie },
      signal: sseAbort.signal,
    })
    assert.equal(sseRes.status, 200)
    const waitTraceSse = (async () => {
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let buf = ""
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        if (buf.includes("trace:updated")) return buf
      }
      return buf
    })()

    await appendFile(
      traceLogPath,
      `${JSON.stringify({
        schema_version: 2,
        record: "span.end",
        session_id: sourceNativeId,
        run_id: "run-stub-1",
        span_id: "sp-root",
        status: "SUCCESS",
        ts_ms: 5320,
      })}\n`,
      "utf8",
    )

    const traceSseRaw = await Promise.race([
      waitTraceSse,
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error("等待 SSE trace:updated 超时")), 4000)),
    ])
    sseAbort.abort()
    assert.match(traceSseRaw, /trace:updated/)
  } finally {
    await localServer.close()
  }

  // 5) 配置 serviceOrigin 时完整保留企业登录门禁（未登录 signedOut，登录后 signedIn 且无 standaloneLocal）
  let remoteSignedInUser: PersonalAccountProfile | null = null
  const enterpriseUser: PersonalAccountProfile = {
    id: "99999999999999999999999999999999",
    userNo: "ent01",
    userName: "企业研发甲",
    photo: "",
    orgName: "平台架构部",
  }
  const mockRemote = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.from(c))
    const bodyText = Buffer.concat(chunks).toString("utf8")
    res.setHeader("content-type", "application/json; charset=utf-8")
    if (req.url === "/api/v1/auth/me") {
      if (!remoteSignedInUser) {
        res.writeHead(401)
        res.end(JSON.stringify({ message: "未登录企业会话" }))
        return
      }
      res.writeHead(200)
      res.end(JSON.stringify({ user: remoteSignedInUser }))
      return
    }
    if (req.url === "/api/v1/auth/demo-users") {
      res.writeHead(200)
      res.end(JSON.stringify({ users: [enterpriseUser] }))
      return
    }
    if (req.url === "/api/v1/auth/csrf") {
      res.writeHead(200, { "set-cookie": "csrf_sid=ok; Path=/" })
      res.end(JSON.stringify({ csrfToken: "csrf-tok-1" }))
      return
    }
    if (req.url === "/api/v1/auth/demo-login" && req.method === "POST") {
      assert.equal(req.headers["x-csrf-token"], "csrf-tok-1")
      const parsed = JSON.parse(bodyText) as { userNo?: string }
      if (parsed.userNo === "ent01") {
        remoteSignedInUser = enterpriseUser
        res.writeHead(200, { "set-cookie": "ent_session=active; Path=/" })
        res.end(JSON.stringify({ user: enterpriseUser }))
        return
      }
      res.writeHead(403)
      res.end(JSON.stringify({ message: "账号不存在" }))
      return
    }
    if (req.url === "/api/v1/auth/logout" && req.method === "POST") {
      remoteSignedInUser = null
      res.writeHead(200)
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(404)
    res.end(JSON.stringify({ message: "not found" }))
  })
  await new Promise<void>(resolveListen => mockRemote.listen(0, "127.0.0.1", () => resolveListen()))
  const remoteAddr = mockRemote.address()
  const remotePort = typeof remoteAddr === "object" && remoteAddr ? remoteAddr.port : 0
  const remoteOrigin = `http://127.0.0.1:${remotePort}`

  const entServer = await startWebServer({
    port: 0,
    dataDir: enterpriseDataDir,
    serviceOrigin: remoteOrigin,
  })
  try {
    const bootRes = await fetch(entServer.bootstrapUrl, { redirect: "manual" })
    const cookie = (bootRes.headers.get("set-cookie") ?? "").split(";")[0]!

    const beforeLogin = await rpc<PersonalAuthState>(entServer.url, cookie, "auth.getState")
    assert.equal(beforeLogin.ok, true)
    if (beforeLogin.ok) {
      assert.equal(beforeLogin.value.status, "signedOut")
      assert.equal(beforeLogin.value.standaloneLocal, undefined)
    }

    const blockedList = await rpc<readonly LocalConversationRecord[]>(entServer.url, cookie, "localConversations.list")
    assert.equal(blockedList.ok, false)
    if (!blockedList.ok) assert.equal(blockedList.error.code, "AUTHENTICATION_REQUIRED")

    const signedIn = await rpc<PersonalAccountProfile>(entServer.url, cookie, "auth.signIn", { userNo: "ent01" })
    assert.equal(signedIn.ok, true)

    const afterLogin = await rpc<PersonalAuthState>(entServer.url, cookie, "auth.getState")
    assert.equal(afterLogin.ok, true)
    if (afterLogin.ok) {
      assert.equal(afterLogin.value.status, "signedIn")
      assert.equal(afterLogin.value.standaloneLocal, undefined)
    }

    await rpc<null>(entServer.url, cookie, "auth.signOut")
    const afterLogout = await rpc<PersonalAuthState>(entServer.url, cookie, "auth.getState")
    assert.equal(afterLogout.ok && afterLogout.value.status, "signedOut")
  } finally {
    await entServer.close()
    await new Promise<void>(resolveClose => mockRemote.close(() => resolveClose()))
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test("createWebRpcTransport 正确分发 trace:updated 等 SSE 事件并在 401 时触发过期下线", async () => {
  let fakeSource: {
    onmessage: ((event: { readonly data: string }) => void) | null
    onerror: ((event: unknown) => void) | null
    closed: boolean
    close(): void
  } | null = null

  const transport = createWebRpcTransport({
    fetchImpl: (async () => new Response(JSON.stringify({ ok: false }), { status: 401 })) as typeof fetch,
    createEventSource: () => {
      fakeSource = {
        onmessage: null,
        onerror: null,
        closed: false,
        close() {
          this.closed = true
        },
      }
      return fakeSource
    },
  })

  const received: PersonalServerEvent[] = []
  const unsub = transport.subscribe(ev => received.push(ev))
  assert.ok(fakeSource)

  const traceEvent: PersonalServerEvent = {
    event: "trace:updated",
    payload: {
      conversationId: "11111111-1111-4111-8111-111111111111",
      nativeSessionId: "native-sse-1",
      spans: [],
    },
  }
  fakeSource!.onmessage?.({ data: JSON.stringify(encodePersonalRpcJson(traceEvent)) })
  assert.equal(received.length, 1)
  assert.equal(received[0]?.event, "trace:updated")

  await transport.invoke("auth.getState", undefined)
  assert.equal(fakeSource!.closed, true)
  assert.equal(received.at(-1)?.event, "auth:state")
  unsub()
})
