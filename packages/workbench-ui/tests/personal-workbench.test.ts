/** 验证 @workbench/workbench-ui/personal 可独立于桌面宿主装配渲染（未登录态、纯本地免登态、运行态设置、轨迹、分叉与 Git/Checkpoint 开关）。 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { LocalAcpSessionState } from "@workbench/acp-runtime/types"
import type {
  PersonalPlatformHost,
  PersonalRpcTransport,
  PersonalServerEvent,
  TraceSpanEvent,
} from "@workbench/local-core/contracts"
import { TraceView } from "@workbench/workbench-ui"
import { applyAcpExecutionEvent, emptyAcpExecutionView } from "@workbench/workbench-ui/acp"
import type { ConversationScope, DirectoryScope } from "@workbench/workbench-ui/contracts"
import { extractForkableTurnId, formatAssistantRunSummary } from "@workbench/workbench-ui/conversation"
import { DirectoryDock, type DirectoryDockProps } from "@workbench/workbench-ui/directory"
import {
  createPersonalRpcPorts,
  PersonalSettingsDialog,
  PersonalWorkbenchApp,
} from "@workbench/workbench-ui/personal"
import {
  AgentSessionPage,
  EMPTY_CONVERSATION_VIEW_STATE,
  SessionCentralTabBar,
  type AgentSessionPort,
} from "@workbench/workbench-ui/session"

function createMockTransport(options: { signedIn: boolean; standaloneLocal?: boolean }): {
  transport: PersonalRpcTransport
  calls: string[]
  emit: (event: PersonalServerEvent) => void
} {
  const calls: string[] = []
  const listeners = new Set<(event: PersonalServerEvent) => void>()
  const user = { id: "11111111111111111111111111111111", userNo: "dev01", userName: "张工", photo: "" }
  const transport: PersonalRpcTransport = {
    async invoke(method, _params) {
      calls.push(method)
      if (method === "auth.getState") {
        return {
          ok: true,
          value: options.signedIn
            ? { status: "signedIn", user, ...(options.standaloneLocal ? { standaloneLocal: true } : {}) }
            : { status: "signedOut" },
        } as never
      }
      if (method === "auth.listDemoUsers") {
        return { ok: true, value: { users: [user] } } as never
      }
      if (method === "localConversations.list") {
        return { ok: true, value: [] } as never
      }
      if (method === "localExecution.listProviders") {
        return { ok: true, value: { providers: [{ id: "harness", label: "Harness Code", available: true }], defaultProviderId: "harness" } } as never
      }
      if (method === "personal.load") {
        return { ok: true, value: { revision: 0, data: null } } as never
      }
      return { ok: true, value: null } as never
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return {
    transport,
    calls,
    emit(event) {
      for (const listener of listeners) listener(event)
    },
  }
}

const platform: PersonalPlatformHost = {
  chooseDirectory: async () => null,
  chooseFiles: async () => [],
  chooseContextDirectories: async () => [],
  copyText: async () => {},
  openExternal: async () => {},
}

test("createPersonalRpcPorts 正确转发鉴权、运行态查询、会话分叉、轨迹读取与实时轨迹事件", async () => {
  const { transport, calls, emit } = createMockTransport({ signedIn: true })
  const ports = createPersonalRpcPorts(transport)
  const state = await ports.auth.getState()
  assert.equal(state.ok, true)
  await ports.localExecution.authorizeDirectory?.("/tmp/repo")
  await ports.localExecution.inspectRuntime?.(null)
  await ports.localConversations.forkFromTurn?.({
    sourceConversationId: "11111111-1111-4111-8111-111111111111",
    turnId: "turn-1",
    targetConversationId: "22222222-2222-4222-8222-222222222222",
  })
  await ports.trace?.load("11111111-1111-4111-8111-111111111111")
  await ports.fsBrowser?.list("/tmp", "directories")
  assert.deepEqual(calls, [
    "auth.getState",
    "localExecution.authorizeDirectory",
    "localExecution.inspectRuntime",
    "localConversations.forkFromTurn",
    "trace.load",
    "fsBrowser.list",
  ])

  const receivedTraces: string[] = []
  const unsub = ports.trace?.onUpdated?.(payload => {
    receivedTraces.push(payload.conversationId)
  })
  emit({
    event: "trace:updated",
    payload: {
      conversationId: "11111111-1111-4111-8111-111111111111",
      nativeSessionId: "native-1",
      spans: [],
    },
  })
  unsub?.()
  assert.deepEqual(receivedTraces, ["11111111-1111-4111-8111-111111111111"])
})

test("PersonalWorkbenchApp 未登录时默认渲染账号登录页，纯本地免登模式首屏不闪现登录表单且隐藏账号设置页签", () => {
  const { transport } = createMockTransport({ signedIn: false })
  const ports = createPersonalRpcPorts(transport)
  const loginHtml = renderToStaticMarkup(createElement(PersonalWorkbenchApp, {
    ports,
    platform,
    brandTitle: "Harness Personal Web",
  }))
  assert.ok(loginHtml.includes("Harness Personal Web"))
  assert.ok(loginHtml.includes("账号登录"))

  const standaloneLoadingHtml = renderToStaticMarkup(createElement(PersonalWorkbenchApp, {
    ports,
    platform,
    standaloneLocal: "auto",
    brandTitle: "Harness Personal Web",
  }))
  assert.ok(standaloneLoadingHtml.includes("正在进入本机工作台"))
  assert.ok(!standaloneLoadingHtml.includes("账号登录"))

  const mockControls = {
    state: {
      status: "signedIn" as const,
      user: { id: "11111111111111111111111111111111", userNo: "local", userName: "本机用户", photo: "" },
      standaloneLocal: true,
    },
    action: null,
    notice: "",
    refresh: async () => {},
    signIn: async () => {},
    signOut: async () => {},
  }

  const standaloneSettingsHtml = renderToStaticMarkup(createElement(PersonalSettingsDialog, {
    open: true,
    standaloneLocal: true,
    auth: ports.auth,
    authControls: mockControls,
    localExecution: ports.localExecution,
    executionScope: null,
    checkingProviders: false,
    onRefreshProviders: () => {},
    onClose: () => {},
  }))
  for (const tab of ["模型", "MCP", "Skills", "Agents", "运行状态"]) {
    assert.ok(standaloneSettingsHtml.includes(tab), tab)
  }
  assert.ok(!standaloneSettingsHtml.includes("wb-settings-tab-account"))

  const enterpriseSettingsHtml = renderToStaticMarkup(createElement(PersonalSettingsDialog, {
    open: true,
    standaloneLocal: false,
    auth: ports.auth,
    authControls: mockControls,
    localExecution: ports.localExecution,
    executionScope: null,
    checkingProviders: false,
    onRefreshProviders: () => {},
    onClose: () => {},
  }))
  assert.ok(enterpriseSettingsHtml.includes("wb-settings-tab-account"))
})

test("DirectoryDock showGit=false 隐藏变更页签且回退至文件面板，默认保持桌面端变更页签", () => {
  const available = { enabled: true } as const
  const noop = () => {}
  const directory: DirectoryScope = { directoryId: "demo-dir" }
  const baseDock: DirectoryDockProps = {
    scope: directory,
    directoryName: "演示仓库",
    availability: { state: "available" },
    tree: {
      status: "ready",
      rows: [{ path: "src/index.ts", name: "index.ts", kind: "file", depth: 0, expanded: false, loading: false, hasChildren: false }],
      limited: false,
    },
    files: {},
    changes: {
      status: "ready",
      busy: false,
      repository: { snapshot: "s1", branch: "main", files: [{ path: "src/index.ts", status: "M", version: "1" }] },
    },
    viewState: {
      dockOpen: true,
      dockWidthPx: 320,
      panel: "changes",
      selectedPath: null,
      fileTabs: [],
      activeFilePath: null,
      selectedChanges: [],
      commitMessage: "",
    },
    gates: {
      refreshTree: available,
      openFile: available,
      refreshFile: available,
      openCentral: available,
      refreshChanges: available,
      readDiff: available,
      commit: { enabled: false, reason: "只读" },
      push: { enabled: false, reason: "只读" },
    },
    actions: {
      setDockOpen: noop,
      setDockWidth: noop,
      selectPanel: noop,
      toggleDirectory: noop,
      refreshTree: noop,
      openFile: noop,
      selectFileTab: noop,
      closeFileTab: noop,
      refreshFile: noop,
      openCentralFile: noop,
      refreshChanges: noop,
      readDiff: noop,
      setSelectedChanges: noop,
      setCommitMessage: noop,
      commit: noop,
      push: noop,
    },
  }

  const defaultHtml = renderToStaticMarkup(createElement(DirectoryDock, baseDock))
  assert.ok(defaultHtml.includes('data-panel="changes"'))

  const noGitHtml = renderToStaticMarkup(createElement(DirectoryDock, { ...baseDock, showGit: false }))
  assert.ok(!noGitHtml.includes('data-panel="changes"'))
  assert.ok(noGitHtml.includes('data-active-panel="files"'))
})

test("AgentSessionPage 支持 git/checkpoints/trace/fork 开关、Token 用量格式化、轨迹视图与分叉禁用防重入", () => {
  assert.equal(formatAssistantRunSummary({}), "")
  assert.equal(
    formatAssistantRunSummary({ durationMs: 1250, inputTokens: 1200, outputTokens: 340, cachedTokens: 800 }),
    "1.3 秒 · 输入 1,200 / 输出 340 Token · 缓存 800 Token",
  )
  assert.equal(
    formatAssistantRunSummary({ inputTokens: 50, outputTokens: 10, usageIncomplete: true }),
    "输入 50 / 输出 10 Token（部分统计）",
  )

  assert.equal(
    extractForkableTurnId({
      kind: "message",
      id: "local-turn:turn-abc:assistant",
      role: "assistant",
      text: "已完成",
      runSummary: { backendRunId: "run-1", forkRecordId: "rec-1" },
    }),
    "turn-abc",
  )
  assert.equal(
    extractForkableTurnId({
      kind: "message",
      id: "local-turn:turn-no-meta:assistant",
      role: "assistant",
      text: "无原生锚点",
    }),
    null,
  )

  const scope: ConversationScope = { conversationId: "conv-web-1" }
  const sessionState: LocalAcpSessionState = {
    connected: true,
    authMethods: [],
    configOptions: [],
    availableCommands: [],
    plans: [],
    restoreStatus: { kind: "none" },
  }
  const ready = applyAcpExecutionEvent(emptyAcpExecutionView, {
    kind: "session-state",
    state: { ...sessionState, providerId: "demo" },
  })
  let checkpointCalled = false
  const execution: AgentSessionPort = {
    getAvailability: () => ({ available: true }),
    getView: () => ready,
    codeCheckpoint: async () => {
      checkpointCalled = true
      return { kind: "history", turns: [] }
    },
    send: async () => ({ status: "accepted" }),
  }

  const sampleSpans: readonly TraceSpanEvent[] = [
    {
      schemaVersion: 2,
      spanId: "sp-1",
      runId: "run-1",
      threadId: "native-1",
      parentId: null,
      name: "agent.run",
      kind: "RUN",
      status: "SUCCESS",
      startMs: 1000,
      endMs: 1400,
      durationMs: 400,
      attributes: {},
      payloads: {},
      error: null,
      truncated: false,
    },
    {
      schemaVersion: 2,
      spanId: "sp-2",
      runId: "run-1",
      threadId: "native-1",
      parentId: "sp-1",
      name: "llm.chat",
      kind: "MODEL",
      status: "SUCCESS",
      startMs: 1050,
      endMs: 1350,
      durationMs: 300,
      attributes: { model: "claude-sonnet", input_tokens: 320, output_tokens: 90 },
      payloads: {},
      error: null,
      truncated: false,
    },
  ]

  const entries = [
    { kind: "message" as const, id: "local-turn:t-1:user", role: "user" as const, text: "你好" },
    {
      kind: "message" as const,
      id: "local-turn:t-1:assistant",
      role: "assistant" as const,
      text: "你好！这是第一轮回复。",
      runSummary: {
        durationMs: 900,
        inputTokens: 320,
        outputTokens: 90,
        cachedTokens: 100,
        backendRunId: "run-1",
        forkRecordId: "rec-1",
      },
    },
  ]

  const webHtml = renderToStaticMarkup(createElement(AgentSessionPage, {
    scope,
    directoryPath: "/demo",
    gitSummary: { isGitRepository: true, loading: false, branch: "feature-hidden-branch", changedCount: 3 },
    visible: true,
    contentRevision: 1,
    entries,
    viewState: EMPTY_CONVERSATION_VIEW_STATE,
    execution,
    rendering: { copyText: async () => {} },
    features: { git: false, checkpoints: false, trace: true, fork: true },
    trace: { status: "ready", spans: sampleSpans, nativeSessionId: "native-1" },
    onForkTurn: () => {},
    onViewChange: () => {},
  }))

  assert.equal(checkpointCalled, false)
  // git: false 隐藏底部 Git 分支胶囊
  assert.ok(!webHtml.includes("feature-hidden-branch"))
  // trace: true 渲染顶部「对话 / 轨迹」切换栏，同时保持对话视图与轨迹视图挂载
  assert.ok(webHtml.includes("轨迹"))
  assert.ok(webHtml.includes("wb-conversation-view"))
  assert.ok(webHtml.includes("wb-trace-view"))
  // Token 用量与「从此处分叉」按钮正常渲染且未禁用
  assert.ok(webHtml.includes("输入 320 / 输出 90 Token"))
  assert.ok(webHtml.includes('data-action="fork-turn"'))
  assert.ok(!/<button[^>]*data-action="fork-turn"[^>]*disabled/.test(webHtml))

  // forkBusy: true 时「从此处分叉」按钮处于 disabled 防双击状态
  const busyForkHtml = renderToStaticMarkup(createElement(AgentSessionPage, {
    scope,
    directoryPath: "/demo",
    visible: true,
    contentRevision: 1,
    entries,
    viewState: EMPTY_CONVERSATION_VIEW_STATE,
    execution,
    rendering: { copyText: async () => {} },
    features: { git: false, checkpoints: false, trace: true, fork: true },
    forkBusy: true,
    onForkTurn: () => {},
    onViewChange: () => {},
  }))
  assert.match(busyForkHtml, /<button[^>]*data-action="fork-turn"[^>]*disabled/)

  // SessionCentralTabBar 与 TraceView 独立装配验证
  const tabBarHtml = renderToStaticMarkup(createElement(SessionCentralTabBar, {
    showTrace: true,
    traceActive: true,
    traceSpanCount: 2,
  }))
  assert.ok(tabBarHtml.includes("对话"))
  assert.ok(tabBarHtml.includes("轨迹"))

  const emptyTraceHtml = renderToStaticMarkup(createElement(TraceView, {
    status: "ready",
    spans: [],
    nativeSessionId: null,
  }))
  assert.ok(emptyTraceHtml.includes("当前会话暂无执行轨迹"))
})
