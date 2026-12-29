/** 目录视图的受控输入：由桌面装配方提供数据与动作，组件不访问目录服务。 */

import type { DirectoryScope } from "../contracts/index.js"

/** 当前原目录是否可访问；只读能力通过各动作的可用性分别表达。 */
export type DirectoryAvailability =
  | { state: "available" }
  | { state: "offline" | "denied" | "unavailable"; message: string }

/** 一项操作不可用时由调用方提供可读原因。 */
export type DirectoryActionAvailability = { enabled: true } | { enabled: false; reason: string }

export type DirectoryTreeRow = {
  path: string
  name: string
  kind: "directory" | "file" | "symlink"
  depth: number
  expanded: boolean
  loading: boolean
  hasChildren: boolean
}

export type DirectoryTreeView = {
  status: "loading" | "ready" | "error"
  rows: readonly DirectoryTreeRow[]
  limited: boolean
  message?: string
  freshness?: "live" | "cached"
}

/** 可展示的文件内容；缓存不是当前设备实时读取的证明。 */
export type DirectoryFileContent = {
  path: string
  content: string
  language: string | null
  sizeBytes: number
  lineCount: number
  truncated: boolean
  displayedBytes?: number
  freshness: "live" | "cached"
}

export type DirectoryFileTargetLine = {
  readonly line: number
  readonly endLine?: number
  readonly seq: number
}

export type DirectoryFileView =
  | { status: "loading"; path: string }
  | { status: "ready"; file: DirectoryFileContent; refreshError?: string }
  | { status: "unsupported" | "too-large"; path: string; reason: string; sizeBytes?: number }
  | { status: "error"; path: string; message: string }

/** 变更值仅作为受控输入；实际读取、校验与写入属于目录服务。 */
export type DirectoryChangedFile = {
  path: string
  oldPath?: string
  status: string
  version: string
}

export type DirectoryChangesView = {
  status: "loading" | "ready" | "error"
  busy: boolean
  message?: string
  freshness?: "live" | "cached"
  repository?: {
    snapshot: string
    branch: string
    head?: string
    upstream?: { remote: string; branch: string; ahead: number; behind: number }
    files: readonly DirectoryChangedFile[]
  }
  diff?: { snapshot: string; path: string; text: string; truncated: boolean }
  result?:
    | { commit: "succeeded"; commitSha: string; push: "not-requested" | "succeeded" | "failed" | "unknown"; warning?: string; message?: string }
    | { commit: "failed" | "unknown"; push: "not-requested" | "unknown"; warning?: string; message: string }
}

/** 目录各动作分别可用，组件不根据设备名或仓库状态猜测权限。 */
export type DirectoryActionGates = {
  refreshTree: DirectoryActionAvailability
  openFile: DirectoryActionAvailability
  refreshFile: DirectoryActionAvailability
  openCentral: DirectoryActionAvailability
  refreshChanges: DirectoryActionAvailability
  readDiff: DirectoryActionAvailability
  commit: DirectoryActionAvailability
  push: DirectoryActionAvailability
}

/** 每个 scope 的个人状态由装配方保存，不能随着共享消息广播。 */
export type DirectoryViewState = {
  dockOpen: boolean
  dockWidthPx: number
  panel: "files" | "changes"
  selectedPath: string | null
  fileTabs: readonly { path: string; name: string }[]
  activeFilePath: string | null
  selectedChanges: readonly { path: string; version: string }[]
  commitMessage: string
}

/**
 * 视图只发送用户意图，回调返回不表示文件或 Git 操作已经成功。
 * 上游负责按 scope、路径与请求次序过滤迟到结果。
 * 宿主接收新变更列表时须同步撤销失效版本的选择；确认提交后只清理由本次意图发起且未被用户更新的草稿。
 */
export type DirectoryActions = {
  setDockOpen(scope: DirectoryScope, open: boolean): void
  setDockWidth(scope: DirectoryScope, widthPx: number): void
  selectPanel(scope: DirectoryScope, panel: "files" | "changes"): void
  toggleDirectory(scope: DirectoryScope, path: string): void
  refreshTree(scope: DirectoryScope): void
  openFile(scope: DirectoryScope, path: string): void
  selectFileTab(scope: DirectoryScope, path: string): void
  closeFileTab(scope: DirectoryScope, path: string): void
  refreshFile(scope: DirectoryScope, path: string): void
  openCentralFile(scope: DirectoryScope, path: string): void
  refreshChanges(scope: DirectoryScope): void
  readDiff(scope: DirectoryScope, snapshot: string, path: string): void
  setSelectedChanges(scope: DirectoryScope, selected: DirectoryViewState["selectedChanges"]): void
  setCommitMessage(scope: DirectoryScope, message: string): void
  commit(scope: DirectoryScope, input: { snapshot: string; paths: readonly string[]; message: string; alsoPush: boolean }): void
  push(scope: DirectoryScope, input: { snapshot: string; commitSha: string }): void
}

export type DirectoryGitCommitItem = {
  sha: string
  message: string
  author: string
  timeLabel: string
  head?: boolean
  ahead?: boolean
  files?: readonly { path: string; status: string }[]
}

/** 一个右侧目录区域的全部受控输入和动作。 */
export type DirectoryDockProps = {
  scope: DirectoryScope
  directoryName: string
  availability: DirectoryAvailability
  tree: DirectoryTreeView
  files: Readonly<Record<string, DirectoryFileView>>
  changes: DirectoryChangesView
  gates: DirectoryActionGates
  viewState: DirectoryViewState
  actions: DirectoryActions
  /** 为 false 时隐藏右侧「变更」Tab 与文件树 Git 变更徽标；默认 true（桌面端完整保留）。 */
  showGit?: boolean
  /** 为 true 时点击文件直接触发中央分屏打开，右栏只保留干净文件树与会话信息块。 */
  preferCentralFileOpen?: boolean
  /** 为 true 时变更面板底部渲染产品暂缓态紧凑提交栏，否则保留完整提交表单。 */
  gitDeferred?: boolean
  /** 变更面板“提交记录”子视图数据（可选；为空时诚实提示未接入）。 */
  gitCommits?: readonly DirectoryGitCommitItem[]
  /** 可选会话信息块，渲染于右栏文件树底部。 */
  sessionMeta?: { updatedLabel: string; modeLabel: string }
  /** 点击变更文件或历史提交文件时，回调用于在中央分屏以 Diff 模式打开。 */
  onOpenDiffInCentral?: (path: string, snapshot?: string) => void
}
