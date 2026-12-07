# HC-258 拆分独立工作台 UI 组件包 — 行为与架构规格（Spec）

> 所属任务：[HC-258 任务](../task/HC-258-拆分独立工作台UI组件包.md) · 实施计划：[HC-258 计划](../plan/HC-258-拆分独立工作台UI组件包.md) · 执行清单：[HC-258 清单](../todo/HC-258-拆分独立工作台UI组件包.md)

---

## 1. 架构定位与单一事实源不变量

本次改造对 [HC-231](../spec/HC-231-五层架构与多语言目录重构.md) 的 4-workspace 结构做定向演进：鉴于即将出现第二个独立应用消费方（同仓库内独立启动的无团队 Web 工程），将桌面端通用视图、单机会话组合件与 ACP 视图投影层抽离为第 5 个 npm workspace 包 `packages/workbench-ui`（包名 `@workbench/workbench-ui`）。

### 1.1 更新后的 5-Workspace 依赖拓扑

```text
第 1 层：应用壳（多端消费）
  ├─ desktop/（@workbench/desktop · Electron 桌面协作工作台）
  └─ [后续独立任务] 同仓库独立启动的 Web 工程（仅依赖 workbench-ui + acp-runtime + harness-acp）
        │
        ├─ 消费全部 UI / 单机会话 / ACP 投影 ──▶ packages/workbench-ui（@workbench/workbench-ui）
        │                                          ├─ ./contracts 与基础 UI：零内部包依赖
        │                                          └─ ./acp 与 ./session：仅依赖 @workbench/acp-runtime/types
        ├─ 协作客户端（仅桌面）────────────────▶ packages/collaboration-client（零内部包依赖）
        ├─ 通用 ACP 运行时 ────────────────────▶ packages/acp-runtime（零内部包依赖）
        └─ 可选 Harness 适配（仅宿主）─────────▶ packages/harness-acp ──▶ @workbench/acp-runtime
```

### 1.2 必须满足的 6 条防重复与边界不变量（验收红线）

1. **桌面端零副本**：凡迁入 `packages/workbench-ui` 的组件、纯函数、样式规则和常量，必须从 `desktop/src/` 物理删除；`desktop/` 仅通过 `@workbench/workbench-ui` 公开入口消费，严禁保留过渡 alias、兼容 wrapper 或重名样式覆盖。
2. **单机会话主视图单一源**：`packages/workbench-ui` 导出完整单机 ACP 会话视图 `AgentSessionPage`；`desktop/src/renderer/features/session/local-session-page.tsx` 必须瘦身为薄适配壳（只负责绑定桌面执行范围与注入团队扩展槽），严禁在 `desktop/` 保留重复的 Timeline/Composer/Plan/Diff/Queue/Image 渲染逻辑。
3. **目录分组侧栏单一源**：`packages/workbench-ui` 导出纯无团队的 `SessionDirectorySidebar`；留在 `desktop/` 的双轨 `ProjectNavigation` 的「个人」分栏必须直接组合 `<SessionDirectorySidebar />`，严禁维护第二套目录分组侧栏渲染代码。
4. **纯数据契约单一源**：草稿图片限制常量、待发队列类型与 `isSteerText`、代码快照 `CodeCheckpoint*` 与通用 `Execution*` 类型定义在 `@workbench/workbench-ui/contracts`（零 React、零 DOM、零 Node）；`desktop/src/shared/` 直接 `export` 复用，不维护双份拷贝。
5. **色表与样式单一源**：`packages/workbench-ui/src/theme/colors.css` 是全仓唯一色表，`scripts/workbench/generate-native-theme.mjs` 改读该文件生成 `desktop/src/shared/native-theme.ts`；包内所有 `.ts`/`.tsx` 文件严禁包含副作用 `import "*.css"`。
6. **零团队与零宿主污染**：`packages/workbench-ui/src/` 全量禁止导入 `electron`、Node 内置模块、`@workbench/collaboration-client`、`@workbench/harness-acp`、`@workbench/acp-runtime` 主运行入口（仅允许 `@workbench/acp-runtime/types`），且严禁访问 `window.workbench` / `window.collaborationApps` / `window.localExecution` 等桌面全局对象。

---

## 2. 本地零发包引用、离线内网支持与未来发包能力

### 2.1 三种消费路径统一在一套标准包结构上

| 消费场景 | 引用方式 | 是否需要发 npm 包 / 联网 |
| --- | --- | --- |
| **当前同仓库 `desktop/`** | 纳入根 `package.json` `workspaces`，npm 自动建立本地符号链接 `node_modules/@workbench/workbench-ui -> ../packages/workbench-ui` | **无需发包，完全离线可用** |
| **未来同仓库独立 Web 工程** | 方案 ①：加入根 `workspaces`，与桌面一样通过本地符号链接直接 `import "@workbench/workbench-ui"`；方案 ②：若保持独立目录与独立 `package.json`，可在其自身项目中用本地路径或 `npm --workspace @workbench/workbench-ui pack` 生成的离线 `.tgz` 引用 | **无需私有 npm 源，内网离线可用** |
| **未来内网私有 npm 源分发** | 包内保留标准 `exports`、`"files": ["dist"]`、`"prepack": "npm run build"`、`peerDependencies`（参照 `packages/collaboration-client/package.json` 不写 `"private": true`） | **直接可 `npm publish`，零改造** |

### 2.2 零新增外部依赖（内网迁移约束）
- `packages/workbench-ui` 仅复用仓库根 `package-lock.json` 中已存在的外部依赖版本：
  - `peerDependencies`：`react: "^19.0.0"`、`react-dom: "^19.0.0"`（锁定 React 19，不做 React 18 兼容）；
  - `dependencies`：`@tabler/icons-react: "3.46.0"`、`marked: "17.0.1"`、`shiki: "3.23.0"`、`@workbench/acp-runtime: "0.2.0"`；
  - `devDependencies`：`@types/react: "19.3.0"`、`@types/react-dom: "19.3.0"`、`react: "19.3.0"`、`react-dom: "19.3.0"`；
- 同步根 `package-lock.json` 后不得引入任何新的外网依赖包，且不得出现 `extraneous` 或根锁内 `file:` 链接。

### 2.3 构建与开发联调规范
- **编译方式**：`packages/workbench-ui` 使用 `tsc -p tsconfig.json && node scripts/copy-assets.mjs` 输出标准 ESM `dist/**/*.js`、`dist/**/*.d.ts` 以及镜像 `dist/**/*.css`（保留相对 `@import` 结构），不引入额外 bundler。
- **Watch 辅助**：包内提供 `"watch": "tsc -p tsconfig.json --watch"` 与 `"copy:assets": "node scripts/copy-assets.mjs"`，便于本地联调；根 `package.json` 的 `"dev"` 与 `scripts/workbench/ui-preview.mjs` 均在启动 `desktop` 前先构建 `@workbench/workbench-ui`。
- **禁止 `resolve.alias`**：严格遵守 `scripts/workbench/check-boundaries.mjs` 规则，不得在 `electron.vite.config.ts` 用 `alias` 绕过包导出，确保本地开发与未来离线 `.tgz` / 发包消费行为 100% 一致。
- **Vite 与 Shiki Worker 稳定化**：
  - `packages/workbench-ui/src/rendering/syntax/highlight-service.ts` 默认使用 `new Worker(new URL("./worker.js", import.meta.url), { type: "module" })`（编译后 `dist/rendering/syntax/worker.js` 位于同级目录），并新增可选配置函数 `configureSyntaxHighlight(options: { createWorker?: () => Worker })` 供特殊构建器或 CSP 环境注入自定义 Worker 工厂；
  - `desktop/electron.vite.config.ts` 的 `renderer` 增加 `optimizeDeps: { exclude: ["@workbench/workbench-ui"] }`，防止 Vite 依赖预构建破坏相对路径 Worker URL；
  - `desktop/electron.vite.config.ts` 的 `main` `externalizeDepsPlugin.exclude` 增加 `"@workbench/workbench-ui"`，确保主进程导入 `@workbench/workbench-ui/contracts` 时正确打包。

---

## 3. 目录结构与公开 `exports` 契约

### 3.1 `packages/workbench-ui` 目录树

```text
packages/workbench-ui/
├── package.json
├── tsconfig.json
├── scripts/
│   └── copy-assets.mjs                 # 将 src/**/*.css 镜像复制到 dist/
├── src/
│   ├── index.ts                        # 统一聚合出口
│   ├── styles.css                      # 一站式全量样式入口
│   ├── theme.css                       # 主题令牌 + 基础样式 + 通用控件 + 渲染样式
│   ├── contracts/                      # 【零 React / 零 DOM / 零 Node】纯契约与常量
│   │   ├── index.ts
│   │   ├── scope.ts                    # ConversationScope、DirectoryScope、ConversationFileTarget
│   │   ├── draft.ts                    # DraftImage、DraftImageMimeType、MAX_DRAFT_*、MAX_*_IMAGE_BYTES、DraftAnnotation
│   │   ├── execution.ts                # ExecutionAvailability、ExecutionTool、ExecutionPermission、ExecutionRunSummary、ExecutionSessionState
│   │   ├── prompt-queue.ts             # QueuedPrompt、PromptQueueRecord、PromptQueueView、PromptQueueAction、isSteerText、MAX_QUEUED_PROMPTS
│   │   └── code-checkpoint.ts          # CodeCheckpointAction、CodeCheckpointFileChange、CodeCheckpointTurn、CodeCheckpointReply
│   ├── theme/
│   │   ├── colors.css                  # 全仓唯一色表
│   │   ├── accent.css
│   │   ├── accent.ts
│   │   └── base.css
│   ├── common/
│   │   ├── index.ts
│   │   ├── avatar.ts                   # safeAvatarUrl
│   │   ├── brand.tsx                   # BrandMark、RoleAvatar
│   │   ├── common.css
│   │   ├── file-type-icon.tsx          # FileTypeIcon、fileIconFor
│   │   └── formatters.ts               # formatDuration、formatElapsed、formatUsage、formatContext、formatShortTime、directoryBasename
│   ├── rendering/
│   │   ├── index.ts
│   │   ├── types.ts                    # RenderingActions、MarkdownProps、CodeBlockProps
│   │   ├── rendering.css
│   │   ├── markdown.tsx                # Markdown、FileReference
│   │   ├── code-block.tsx              # CodeBlock
│   │   ├── highlighted-code.tsx        # HighlightedCode
│   │   ├── render-spans.tsx            # renderSpans、sliceSpansPerLine
│   │   ├── file-diff.ts                # parseFileDiff、alignFileDiffHunk
│   │   └── syntax/
│   │       ├── protocol.ts
│   │       ├── language-catalog.ts
│   │       ├── language-loader.ts
│   │       ├── highlight-service.ts    # 含 configureSyntaxHighlight
│   │       ├── use-syntax-highlight.ts
│   │       └── worker.ts
│   ├── layout/
│   │   ├── index.ts
│   │   ├── layout.css
│   │   ├── workbench-layout.tsx        # WorkbenchLayout、WorkbenchHeaderContext
│   │   ├── workbench-rail.tsx          # WorkbenchRail（数据驱动）
│   │   ├── account-popover.tsx         # AccountPopover（通用主题与账户弹层）
│   │   ├── confirm-dialog.tsx          # ConfirmDialog
│   │   └── context-menu.tsx            # ContextMenu、RenameDialog
│   ├── sidebar/
│   │   ├── index.ts
│   │   ├── sidebar.css
│   │   ├── types.ts                    # SessionSidebarEntry、SessionDirectoryGroup、SessionDirectorySidebarProps
│   │   ├── model.ts                    # groupSessionsByDirectory、partitionSessions、planSessionMenu、planDirectoryGroupMenu
│   │   └── session-directory-sidebar.tsx # SessionDirectorySidebar
│   ├── conversation/
│   │   ├── index.ts
│   │   ├── conversation.css
│   │   ├── types.ts
│   │   ├── view.tsx                    # ConversationView
│   │   ├── timeline.tsx                # ConversationTimeline
│   │   ├── timeline-model.ts
│   │   ├── timeline-minimap.tsx
│   │   ├── composer.tsx                # ConversationComposer
│   │   ├── tool-card.tsx               # ConversationToolCard
│   │   ├── tool-blocks.tsx             # ConversationToolBlocks
│   │   ├── interaction.tsx             # ConversationInteraction
│   │   ├── disclosure.tsx
│   │   ├── annotations.tsx
│   │   ├── annotations-codec.ts
│   │   ├── mention-policy.ts
│   │   ├── selection-toolbar.tsx
│   │   ├── image-attachments.tsx
│   │   ├── image-sizing.ts
│   │   ├── image-compression.ts
│   │   ├── image-preview-cache.ts      # 通用浏览器 Blob URL 缓存
│   │   ├── use-scroll-fade.ts
│   │   └── use-timeline-scroll.ts
│   ├── directory/                      # 原 project/（去除云端 Project 歧义）
│   │   ├── index.ts
│   │   ├── directory.css
│   │   ├── types.ts                    # DirectoryDockProps、DirectoryTreeView、DirectoryFileView 等
│   │   ├── directory-dock.tsx          # DirectoryDock
│   │   ├── file-tree.tsx
│   │   ├── file-view.tsx               # FileTab、FilePanel
│   │   ├── git-panel.tsx
│   │   └── git-diff.tsx                # GitDiffView（正式公开导出）
│   ├── acp/                            # 纯 TS，零 React/DOM，仅依赖 @workbench/acp-runtime/types
│   │   ├── index.ts
│   │   ├── execution-view.ts           # AcpExecutionView、AcpExecutionEvent、applyAcpExecutionEvent、projectAcpExecution 等
│   │   ├── elicitation-form.ts         # toConversationInteraction、toElicitationAnswer 等
│   │   └── turn-checkpoint-model.ts    # buildTurnDiffTree、summarizeCheckpointFiles、matchTurnSpans
│   └── session/
│       ├── index.ts
│       ├── session.css
│       ├── types.ts                    # AgentSessionPort、AgentSessionPageProps、DirectoryGitSummary、SessionCentralFilesState
│       ├── session-state.ts            # EMPTY_CONVERSATION_VIEW_STATE、applyConversationViewChange、buildDirectoryContextView、handleDirectoryContextAction、resolveSessionFileReference、conversationToMarkdown、isToolCallMarkupTitle、resolveConversationTitle
│       ├── session-center.tsx          # SessionCentralTabBar、SessionCentralFilePanels、SessionDirectoryGuideDock
│       ├── code-checkpoint-panel.tsx   # TurnChangedFilesCard、TurnDiffPane、CheckpointRestoreDialog
│       ├── prompt-queue-panel.tsx      # PromptQueuePanel
│       ├── agent-preflight-card.tsx    # AgentPreflightCard
│       ├── new-session-page.tsx        # NewSessionPage、NewSessionDraft
│       └── agent-session-page.tsx      # AgentSessionPage
└── tests/
    ├── annotations-codec.test.ts
    ├── composer-context-ui.test.ts
    ├── elicitation-form.test.ts
    ├── execution-view.test.ts
    ├── image-sizing.test.ts
    ├── session-sidebar.test.ts
    ├── standalone-web-composition.test.ts # 零协作/零 desktop 依赖的独立组装回归锚点
    ├── timeline-model.test.ts
    └── turn-checkpoint-model.test.ts
```

### 3.2 `packages/workbench-ui/package.json` 导出声明

```json
{
  "name": "@workbench/workbench-ui",
  "version": "0.2.0",
  "type": "module",
  "engines": { "node": ">=22.12.0" },
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "files": ["dist"],
  "exports": {
    ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" },
    "./contracts": { "types": "./dist/contracts/index.d.ts", "import": "./dist/contracts/index.js" },
    "./common": { "types": "./dist/common/index.d.ts", "import": "./dist/common/index.js" },
    "./rendering": { "types": "./dist/rendering/index.d.ts", "import": "./dist/rendering/index.js" },
    "./layout": { "types": "./dist/layout/index.d.ts", "import": "./dist/layout/index.js" },
    "./sidebar": { "types": "./dist/sidebar/index.d.ts", "import": "./dist/sidebar/index.js" },
    "./conversation": { "types": "./dist/conversation/index.d.ts", "import": "./dist/conversation/index.js" },
    "./directory": { "types": "./dist/directory/index.d.ts", "import": "./dist/directory/index.js" },
    "./acp": { "types": "./dist/acp/index.d.ts", "import": "./dist/acp/index.js" },
    "./session": { "types": "./dist/session/index.d.ts", "import": "./dist/session/index.js" },
    "./styles.css": "./dist/styles.css",
    "./theme.css": "./dist/theme.css",
    "./styles/layout.css": "./dist/layout/layout.css",
    "./styles/sidebar.css": "./dist/sidebar/sidebar.css",
    "./styles/conversation.css": "./dist/conversation/conversation.css",
    "./styles/directory.css": "./dist/directory/directory.css",
    "./styles/session.css": "./dist/session/session.css"
  }
}
```

---

## 4. 公共语义 Props 与接口契约（严格去团队语义）

按照仓库领域词汇约定（`CONTEXT.md`：`Workspace` 特指团队，`Project` 特指团队协作项目），公共包全部使用无团队语义命名，且**不为旧内部名称保留 alias 或兼容垫片**。

### 4.1 命名与语义转换清单

| 旧名称（原 `desktop/`） | 新公共名称（`@workbench/workbench-ui`） | 关键语义变更 |
| --- | --- | --- |
| `ConversationScope` (`namespace`/`accountId`/`workspaceId`/`conversationId` 全必填) | `ConversationScope` | `{ readonly conversationId: string; readonly namespace?: string; readonly ownerId?: string; readonly contextId?: string }`（仅 `conversationId` 必填） |
| `ConversationProjectTarget` (`deviceId`/`projectId`) | `ConversationFileTarget` | `{ readonly targetId: string; readonly rootId?: string }` |
| `ConversationPersonalState` / `ConversationPersonalChange` | `ConversationViewState` / `ConversationViewChange` | 去除“个人 vs 团队”对照语义，表达通用本地阅读与草稿状态 |
| `ConversationCollaborationCandidate` / `Result` / `onRequestCollaborationCandidates` / `onSelectCollaborationCandidate` | `ConversationMentionCandidate` / `Result` / `onRequestMentionCandidates` / `onSelectMentionCandidate` | `kind: string`，支持任意扩展 `@` 提及来源 |
| `ProjectScope` (`namespace`/`accountId`/`workspaceId`/`deviceId`/`projectId`) | `DirectoryScope` | `{ readonly directoryId: string; readonly namespace?: string; readonly ownerId?: string; readonly contextId?: string }`（仅 `directoryId` 必填） |
| `ProjectDock` / `ProjectDockProps` / `ProjectTree*` / `ProjectFile*` / `ProjectChanges*` / `ProjectGates` / `ProjectPersonalView` / `ProjectActions` | `DirectoryDock` / `DirectoryDockProps` / `DirectoryTree*` / `DirectoryFile*` / `DirectoryChanges*` / `DirectoryActionGates` / `DirectoryViewState` / `DirectoryActions` | `projectName` → `directoryName`；统一归入 `./directory` |
| `ProjectFileTab` / `ProjectFilePanel` / `ProjectGitDiff` | `FileTab` / `FilePanel` / `GitDiffView` | 消费 `DirectoryScope`；`GitDiffView` 正式公开导出 |
| `CollaborationContextView` | `WorkbenchHeaderContext` | `{ title: string; subtitle?: string; breadcrumb?: string; metaItems?: readonly string[] }` |
| `AppRail` / `WorkbenchNavId` | `WorkbenchRail` / `RailNavItem` | 由数据驱动 `items: readonly RailNavItem[]`、`utilityItems?: readonly RailNavItem[]`、`brand?: ReactNode`、`footer?: ReactNode` 拼装，不硬编码 Inbox/看板/知识 |
| `UserPopover` | `AccountPopover` | `{ open, anchorEl, displayName, avatarUrl?, statusText?, themeMode, onSetThemeMode, actions?: readonly AccountPopoverAction[], onClose }`，不硬编码团队离线文案 |
| `SessionContextMenu` / `RenameSessionDialog` | `ContextMenu` / `RenameDialog` | 通用上下文菜单与重命名弹窗 |
| `NavigationPersonalEntry` / `PersonalNavigationDirectoryGroup` | `SessionSidebarEntry` / `SessionDirectoryGroup` | 移除 `shareStatus` 硬编码，改为通用 `badge?` 与 `deleteDisabledReason?` |
| `PersonalNewSessionPage` / `PersonalNewSessionDraft` | `NewSessionPage` / `NewSessionDraft` | 去除 `accountId` 必填与“个人”文案硬编码，提供可选文案覆盖 |
| `LocalExecutionView` / `LocalExecutionViewUpdate` | `AcpExecutionView` / `AcpExecutionEvent` | 移除 `uploadFailures` / `syncedTurnRanges` / `teamAssets` |
| `LocalSessionPage` / `LocalSessionExecutionPort` | `AgentSessionPage` / `AgentSessionPort` | 剥离 `ProjectConversationSummary`、`SessionExecutionScope`、`window.collaborationApps`、`KnowledgeDraftButton`、`teamAssets`、`knowledgeStatus`，统一经 `extensions` 槽位注入 |

### 4.2 核心公开接口规范

#### (1) `SessionDirectorySidebar`（`./sidebar`）
- **输入**：`groups: readonly SessionDirectoryGroup[]`、`pinnedEntries?`、`archivedEntries?`、`selectedSessionId`、`landingSessionId?`、`search`、`includeArchived?`、可选标题/按钮文案（`sectionTitle`、`newSessionLabel`、`newSessionActive`）、可选插槽（`headerSlot`、`footerSlot`）及 `actions`。
- **内置行为**：
  - 置顶区（`pinnedEntries`）、按目录折叠分组区（`groups`，默认展开，按目录键记录折叠态，`landingSessionId` 自动展开并滚动定位）、底部折叠已归档区（`archivedEntries`，搜索时受 `includeArchived` 控制）；
  - 本地标题/目录过滤、右键菜单与行尾「更多」按钮、目录分组标题行「更多」按钮；
  - 内置 `RenameDialog` 与 `ConfirmDialog`（单条删除确认、整组归档确认、整组删除必须勾选“我已了解，不会删除磁盘目录”）；
  - 菜单规划纯函数 `planSessionMenu`、`planDirectoryGroupMenu` 与分组纯函数 `groupSessionsByDirectory`、`partitionSessions` 同步导出；
  - 通过 `actions.getExtraSessionMenuItems?(entry)` 允许桌面端无侵入插入“发布到项目…”等扩展菜单项，组件自身不知道团队或发布概念。

#### (2) `AgentSessionPage` & `AgentSessionPort`（`./session`）
- **职责**：完整承载单机 ACP 会话的全部视图与交互：
  - `ConversationView` + `SelectionToolbar`（划选添加到对话）+ 图片粘贴压缩/落盘/预览缓存；
  - ACP 权限审批卡片 + `elicitation` 结构化表单（提问、计划确认预览与放大弹窗、目标确认、拒绝反馈、通用 JSON Schema）；
  - Agent 执行计划卡（`entries`/`markdown`/`file`）+ 折叠与放大弹窗；
  - 待发消息队列条（`PromptQueuePanel`）与运行中追发（`onSteer`）；
  - 轮次代码变更卡片（`TurnChangedFilesCard`）、用户消息悬停回退按钮、分栏轮次 Diff（`TurnDiffPane`）与回退确认弹窗（`CheckpointRestoreDialog`）；
  - 中央分栏文件/Git Diff 页签面板（`SessionCentralFilePanels`）；
  - 输入区顶部工作目录切换条与 Git 分支摘要条。
- **通用扩展槽 `extensions`**（无团队场景全部可省略）：
  - `headerSlot?: ReactNode`（桌面用于 `SessionMetaHeader`）；
  - `topBannerSlot?: ReactNode`（桌面用于项目共享附件区 `SharedAttachments`）；
  - `floatingActionSlot?: ReactNode`（桌面用于右上角 `KnowledgeDraftButton`）；
  - `composerExtraSlot?: ReactNode`（桌面用于额外输入栏附件/提示）；
  - `extraDiagnostics?: readonly string[]`（桌面用于追加 `teamAssets` 不可用提示）；
  - `extraStatusText?: string`（桌面用于追加 `knowledgeStatus` 或 `uploadFailures` 状态提示）；
  - `mentionBadgeLabel?: string`、`references?`、`onReferenceAction?`、`onRequestMentionCandidates?`、`onSelectMentionCandidate?`；
  - `transformEntries?: (entries: readonly ConversationTimelineEntry[]) => readonly ConversationTimelineEntry[]`（桌面用于接入 `renderHistoryReferences` 与 `withKnowledgeToolFeedback`）。

#### (3) `@workbench/workbench-ui/acp` 纯投影与桌面云同步剥离
- `execution-view.ts` 只处理纯 ACP 轮次与会话能力投影：
  - `applyAcpExecutionEvent(view, event)`：归并 `accepted`、`steered`、`context-tool`、`tool`、`assistant-text`、`thought`、`permission`、`permission-decision`、`elicitation`、`elicitation-decision`、`session-state`、`finished`；
  - `projectAcpExecution(base, execution)`：将历史条目与实时 ACP 执行条目合并并生成 `ConversationViewProps` 的 `entries`/`contentRevision`/`activity`/`composer`；
  - `buildAcpComposerCapabilities(...)`、`describeAcpPermissionRequest(...)`、`extractFileAttachments(...)`、`collectSessionDiagnostics(state, extraDiagnostics)`。
- 桌面端在 `desktop/src/renderer/features/session/cloud-sync-merge.ts` 保留纯函数 `mergeCloudSyncedTurns(baseEntries, executionEntries, syncedTurnRanges)` 与 `uploadFailures` 状态提取，专门服务桌面云同步去重，不再混入公共包。

---

## 5. 样式切分与桌面端留存边界

### 5.1 CSS 拆分对照（零重复规则）
- **迁入 `packages/workbench-ui` 并汇总到 `src/styles.css`**：
  - `theme/colors.css`、`theme/accent.css`、`theme/base.css`、`common/common.css`、`rendering/rendering.css`（同时汇总在 `theme.css`）；
  - `layout/layout.css`；
  - `sidebar/sidebar.css`（从原 `navigation.css` 拆分：通用侧栏、搜索、置顶/目录折叠分组/已归档、会话行、右键菜单、重命名与确认弹窗）；
  - `conversation/conversation.css`；
  - `directory/directory.css`（原 `project.css`）；
  - `session/session.css`（从原 `session.css` 拆分：单机会话舞台、分栏文件/Diff、计划卡与放大弹窗、待发队列、轮次变更卡/Diff 面板/回退弹窗、新建会话欢迎页；并从 `personal-sessions.css` 迁入 `AgentPreflightCard` 样式）。
- **留在 `desktop/`**：
  - `desktop/src/renderer/features/identity/identity.css`；
  - `desktop/src/renderer/features/project-navigation/project-navigation.css`（Workspace/Project 切换器、双轨分段切换、成员组、团队离线卡等）；
  - `desktop/src/renderer/features/session/remote-session.css`（跨机器只读会话简报卡与同步横幅 `.session-remote-*`、`.brief-card`）；
  - `desktop/src/renderer/features/personal-sessions/personal-sessions.css`（仅保留发布/停止共享弹窗与顶部团队元信息栏 `.psess-chat-head` 等）。
- **桌面入口加载**：`desktop/src/renderer/main.tsx` 引入 `@workbench/workbench-ui/styles.css`，删除原来分散的多条 `../ui/**/*.css` 导入。

### 5.2 留在 `desktop/` 的模块清单
- `desktop/src/renderer/features/identity/`（原 `desktop/src/ui/identity/`）；
- `desktop/src/renderer/features/project-navigation/project-navigation.tsx` 与 `members.ts`（组合 `<SessionDirectorySidebar />`）；
- `desktop/src/renderer/features/session/local-session-page.tsx`（薄适配壳，委托 `<AgentSessionPage />`）；
- `desktop/src/renderer/features/session/cloud-sync-merge.ts`；
- 全部协作页面（`board`、`inbox`、`collaboration`、`collaboration-views`、`team-assets`、`knowledge-drafts`、`workbench-context`、`admin`、`search`、`project-updates`、`workspace`、`remote-session-page.tsx`、`publish-conversation-dialog.tsx`、`stop-sharing-dialog.tsx`、`session-meta-header.tsx`）；
- 5 套预览入口 `desktop/src/renderer/hc205~hc218-preview/`（全部切换为从 `@workbench/workbench-ui` 导入）。

---

## 6. 工程门禁与周边脚本联动规格

1. **磁盘残余清理**：实施前先清理主仓库本地历史未跟踪目录 `packages/workbench-ui/{dist,node_modules}`。
2. **`scripts/workbench/check-boundaries.mjs`**：
   - `allowed` 更新为 5 个显式 workspace：
     - `"packages/collaboration-client": []`
     - `"packages/acp-runtime": []`
     - `"packages/harness-acp": ["@workbench/acp-runtime"]`
     - `"packages/workbench-ui": ["@workbench/acp-runtime"]`
     - `"desktop": ["@workbench/collaboration-client", "@workbench/acp-runtime", "@workbench/harness-acp", "@workbench/workbench-ui"]`
   - 从 `retiredPaths` 移除 `"packages/workbench-ui"`（仍保留 `@workbench\/ui` 于 `forbidden` 禁止旧包名回流）；
   - 新增静态校验规则并补齐 `selfCheck()` 夹具：
     - `packages/workbench-ui` 禁止 `electron`、Node 内置模块、`@workbench/collaboration-client`、`@workbench/harness-acp`、`@workbench/acp-runtime` 根入口（仅允许 `@workbench/acp-runtime/types`）；
     - `packages/workbench-ui/src/contracts/**` 禁止 `react`、`react-dom`、`@tabler/icons-react`、`marked`、`shiki`；
     - `packages/workbench-ui/src/**/*.{ts,tsx}` 禁止导入 `.css`；
     - `desktop/src/{main,preload}/**` 仅允许导入 `@workbench/workbench-ui/contracts`，禁止导入其他 React 子入口。
3. **`scripts/project/docs.ts`**：从 `RETIRED_PATH_PREFIXES` 移除 `"packages/workbench-ui/"`。
4. **`scripts/workbench/generate-native-theme.mjs`**：色表输入路径改为 `../../packages/workbench-ui/src/theme/colors.css`。
5. **`scripts/workbench/ui-preview.mjs`**：前置构建加入 `--workspace @workbench/workbench-ui`。
6. **`scripts/workbench/smoke-file-rendering.mjs`**：改为直接导入 `@workbench/workbench-ui` 公开入口验证（移除旧的 CSS stub 注册，借此顺带校验包内零 CSS 副作用导入）。
7. **文档同步**：更新主仓库 `AGENTS.md`、`README.md`、`docs/developer/architecture/架构总览.md` 与 `docs/developer/architecture/Agent接入架构.md`。

---

## 7. 验收与 Review 判定基准

全部满足以下条件方可标记 `HC-258` 为 `待验收`：
1. 全部自动化命令零报错通过：`npm run build`、`npm run typecheck`、`npm run check:boundaries -- --self-check`、`npm run project:check`、`npm run test:project`、`npm --workspace @workbench/workbench-ui test`、`npm --workspace @workbench/desktop test`、`node scripts/workbench/smoke-file-rendering.mjs`；
2. `packages/workbench-ui/tests/standalone-web-composition.test.ts` 通过，机器证明仅依赖 `@workbench/workbench-ui` + `@workbench/acp-runtime/types`（零协作包、零 `desktop/`）即可无错误拼装单机「目录分组侧栏 + ACP 会话页 + 右栏文件/Git」页面；
3. `npm --workspace @workbench/workbench-ui pack --dry-run` 输出仅包含 `dist/` 与 `package.json`，无测试文件、无源码泄露、无外部未声明依赖；
4. 真实 Electron 启动冒烟确认：个人空间目录分组侧栏、新建会话页、ACP 对话与工具卡、Shiki 代码块语法高亮（确认 Worker 实际加载成功）、划选加对话、图片粘贴、轮次变更卡与分栏 Diff、右栏文件树与 Git、浅/深色切换、团队双轨切换均正常；
5. 完整满足第 1.2 节 6 条防重复与边界红线。
