/** 用真实 exports 组装单机应用。编译和渲染只需要 React、公共 UI 包和 ACP 公开类型。 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { LocalAcpSessionState } from "@workbench/acp-runtime/types"
import { applyAcpExecutionEvent, emptyAcpExecutionView } from "@workbench/workbench-ui/acp"
import type { ConversationScope, DirectoryScope } from "@workbench/workbench-ui/contracts"
import { DirectoryDock, type DirectoryDockProps } from "@workbench/workbench-ui/directory"
import { WorkbenchLayout, WorkbenchRail } from "@workbench/workbench-ui/layout"
import { AgentSessionPage, EMPTY_CONVERSATION_VIEW_STATE, type AgentSessionPort } from "@workbench/workbench-ui/session"
import { SessionDirectorySidebar } from "@workbench/workbench-ui/sidebar"

test("只提供会话、目录标识和应用端口即可装配单机工作台", () => {
  const scope = { conversationId: "demo-session" } satisfies ConversationScope
  const directory = { directoryId: "demo-directory" } satisfies DirectoryScope
  const state: LocalAcpSessionState = {
    connected: true, authMethods: [], configOptions: [], availableCommands: [],
    plans: [], restoreStatus: { kind: "none" },
  }
  const available = { enabled: true } as const
  const noop = () => {}
  const ready = applyAcpExecutionEvent(emptyAcpExecutionView, { kind: "session-state", state: { ...state, providerId: "demo" } })
  const execution: AgentSessionPort = {
    getAvailability: () => ({ available: true }),
    getView: () => ready,
    send: async () => ({ status: "accepted" }),
  }
  const dock: DirectoryDockProps = {
    scope: directory, directoryName: "演示目录", availability: { state: "available" },
    tree: { status: "ready", rows: [{ path: "app.ts", name: "app.ts", kind: "file", depth: 0, expanded: false, loading: false, hasChildren: false }], limited: false },
    files: {}, changes: { status: "ready", busy: false, repository: { snapshot: "v1", branch: "main", files: [] } },
    viewState: { dockOpen: true, dockWidthPx: 320, panel: "files", selectedPath: null, fileTabs: [], activeFilePath: null, selectedChanges: [], commitMessage: "" },
    gates: { refreshTree: available, openFile: available, refreshFile: available, openCentral: available,
      refreshChanges: available, readDiff: available, commit: { enabled: false, reason: "只读" }, push: { enabled: false, reason: "只读" } },
    actions: {
      setDockOpen: noop, setDockWidth: noop, selectPanel: noop, toggleDirectory: noop, refreshTree: noop, openFile: noop,
      selectFileTab: noop, closeFileTab: noop, refreshFile: noop, openCentralFile: noop, refreshChanges: noop, readDiff: noop,
      setSelectedChanges: noop, setCommitMessage: noop, commit: noop, push: noop,
    },
  }
  const html = renderToStaticMarkup(createElement(WorkbenchLayout, {
    context: { title: "单机会话" },
    rail: createElement(WorkbenchRail, { items: [{ id: "session", label: "会话", icon: "●", onSelect: noop }] }),
    navigation: createElement(SessionDirectorySidebar, {
      groups: [{ directoryKey: "demo-directory", directoryPath: "/demo", label: "演示目录", records: [
        { conversationId: scope.conversationId, title: "目录分组中的会话", timeLabel: "09:10", status: "idle" },
      ] }],
      search: "", selectedSessionId: scope.conversationId, actions: { selectSession: noop },
    }),
    center: createElement(AgentSessionPage, {
      scope, directoryPath: "/demo", visible: true, contentRevision: 1,
      entries: [{ kind: "message", id: "m-1", role: "assistant", text: "独立 ACP 回复" }],
      viewState: EMPTY_CONVERSATION_VIEW_STATE, execution, rendering: {}, onViewChange: noop,
    }),
    right: () => createElement(DirectoryDock, dock),
    leftOpen: true, leftWidthPx: 304, rightOpen: true, rightWidthPx: 320,
    setPanelOpen: noop, setPanelWidth: noop, settings: null, settingsOpen: false, closeSettings: noop,
  }))
  for (const text of ["目录分组中的会话", "独立 ACP 回复", "app.ts", "变更"]) assert.ok(html.includes(text), text)
})
