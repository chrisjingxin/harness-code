# HC-258 拆分独立工作台 UI 组件包 — 实施计划（Plan）

> 所属任务：[HC-258 任务](../task/HC-258-拆分独立工作台UI组件包.md) · 行为规格：[HC-258 规格](../spec/HC-258-拆分独立工作台UI组件包.md) · 执行清单：[HC-258 清单](../todo/HC-258-拆分独立工作台UI组件包.md)

## 执行顺序与纪律

按**自底向上、每停点全仓可编译可验证**的顺序推进：
`工程底座与纯契约 → 基础渲染与核心视图 → 目录分组侧栏抽离 → ACP 投影与单机会话组合件 → 样式总入口收口与交付冒烟`。

实施约束：
- **先删旧源再建新源，绝不留双份**：凡迁入 `packages/workbench-ui` 的文件与样式，在同一停点内同步从 `desktop/src/` 物理删除，并切换全部桌面调用方，不保留过渡 alias 或 wrapper；
- **零新增外部依赖、零 npm 发包**：仅通过根 npm workspace 本地符号链接消费，复用根 `package-lock.json` 既有外部包版本；
- **React 19 基准**：不引入 React 18 兼容垫片；
- **停点自验**：每个停点完成后必须跑通对应最小验证命令并更新 Todo 勾选，切勿跳过边界检查与类型检查。

---

## 停点 1 · 包骨架、`./contracts`、基础渲染层与 5-Workspace 门禁

- **目标**：建立可编译、通过边界门禁的 `packages/workbench-ui` 底座，实现全仓纯数据常量与基础渲染（主题、图标、Markdown、代码高亮）的单一事实源切换。
- **核心改动**：
  1. 清理主仓库本地历史未跟踪残余目录 `packages/workbench-ui/{dist,node_modules}`；
  2. 新建 `packages/workbench-ui/{package.json,tsconfig.json,scripts/copy-assets.mjs}`，声明标准 `exports`、`files: ["dist"]`、`prepack`、`peerDependencies`（React 19）与 `watch` 脚本，不新增任何外部依赖；
  3. 建立 `src/contracts/`（`scope.ts`、`draft.ts`、`execution.ts`、`prompt-queue.ts`、`code-checkpoint.ts`），零 React / 零 DOM / 零 Node；
  4. 迁入 `src/theme/*`、`src/theme.css`、`src/common/*`（合并 `formatShortTime`、`directoryBasename`）、`src/rendering/*`（`highlight-service.ts` 增加 `configureSyntaxHighlight` 钩子），确认 TS/TSX 零 `.css` 导入；
  5. 更新根 `package.json`（5-workspace 与 `dev` 前置构建）、刷新根 `package-lock.json`、`scripts/workbench/check-boundaries.mjs`（5-workspace 矩阵 + `@workbench/workbench-ui` 与 `desktop/{main,preload}` 静态隔离规则 + `selfCheck` 夹具）、`scripts/project/docs.ts`、`scripts/workbench/generate-native-theme.mjs`、`scripts/workbench/ui-preview.mjs`、`desktop/package.json` 与 `desktop/electron.vite.config.ts`（`main` exclude + `renderer` `optimizeDeps.exclude`）；
  6. `desktop/src/shared/` 改从 `@workbench/workbench-ui/contracts` 复用常量与纯 DTO，删除重复定义；`desktop/` 全部 `Markdown`/`CodeBlock`/`HighlightedCode`/`FileTypeIcon`/`BrandMark`/`accent` 切向 `@workbench/workbench-ui`。
- **观察与验证方式**：
  - `npm run build`、`npm run typecheck`、`npm run check:boundaries -- --self-check`、`node scripts/workbench/smoke-file-rendering.mjs` 通过；
  - `desktop/src/shared/native-theme.ts` 成功由 `packages/workbench-ui/src/theme/colors.css` 生成。

## 停点 2 · 对话、目录文件与布局核心组件公共语义化迁移

- **目标**：将对话、目录文件/Git 与三栏外壳组件整体迁出 `desktop/src/ui/`，并完成去团队公共语义重构。
- **核心改动**：
  1. 迁入并重构 `src/conversation/*`（含 `image-preview-cache.ts`）：公共语义化 `ConversationScope`、`ConversationFileTarget`、`ConversationViewState`、`ConversationViewChange`、`ConversationMentionCandidate`；
  2. 迁入并重构 `src/directory/*`（原 `project/`）：更名为 `DirectoryDock`、`FileTab`、`FilePanel`、`GitDiffView`（正式公开导出），消费 `DirectoryScope`；
  3. 迁入并重构 `src/layout/*`：`WorkbenchLayout`（`WorkbenchHeaderContext`）、数据驱动 `WorkbenchRail`（原 `AppRail`）、通用 `AccountPopover`（原 `UserPopover`）、`ConfirmDialog`、`ContextMenu`、`RenameDialog`；
  4. 将 `desktop/src/ui/identity/` 移至 `desktop/src/renderer/features/identity/`；
  5. 迁移 `annotations-codec`、`image-sizing`、`timeline-model`、`composer-context-ui` 测试到 `packages/workbench-ui/tests/`，并全量更新 `desktop/`（含 `hc205`/`hc206`/`hc207` 预览入口）的导入与 Props。
- **观察与验证方式**：
  - `npm --workspace @workbench/workbench-ui test`、`npm run build`、`npm run typecheck` 通过；
  - `npm run dev` 启动桌面端，对话时间线、输入框、右栏文件树与 Git、顶栏与 Rail 正常展示且浅/深色切换正常。

## 停点 3 · 抽离目录分组侧栏 `SessionDirectorySidebar`，桌面双轨侧栏组合复用

- **目标**：彻底清零 `desktop/src/ui/`，抽离无团队的目录分组会话侧栏供桌面个人空间与未来 Web 端共用。
- **核心改动**：
  1. 在 `packages/workbench-ui/src/sidebar/` 实现 `SessionDirectorySidebar`、纯模型 `groupSessionsByDirectory` / `partitionSessions` / `planSessionMenu` / `planDirectoryGroupMenu` 与独立样式 `sidebar.css`；
  2. 补齐 `packages/workbench-ui/tests/session-sidebar.test.ts`（覆盖目录分组、置顶、归档、本地过滤、右键菜单与宿主扩展菜单项）；
  3. 将团队双轨导航 `ProjectNavigation` 与 `members.ts` 迁入 `desktop/src/renderer/features/project-navigation/`，其「个人」分栏直接渲染 `<SessionDirectorySidebar />` 并通过 `getExtraSessionMenuItems` / `footerSlot` 注入团队发布菜单与底部提示，删除 `desktop/src/ui/` 空目录与重复侧栏样式；
  4. 同步适配 `desktop/src/renderer/hc217-preview/`、`hc218-preview/` 与 `desktop/tests/workbench-dual-shell.test.ts`。
- **观察与验证方式**：
  - `desktop/src/ui/` 目录不存在；
  - `npm --workspace @workbench/workbench-ui test` 与 `desktop/tests/workbench-dual-shell.test.ts` 通过；
  - `npm run dev` 观察个人空间目录分组折叠、置顶、已归档、右键菜单（含“发布到项目…”）及目录「更多」菜单与重构前完全一致。

## 停点 4 · 迁入 `./acp` 投影层与 `./session` 单机会话组合件，`LocalSessionPage` 瘦身

- **目标**：交付方案 B 核心价值——将 ACP 协议到 UI 的投影、Elicitation 表单解析与完整单机会话视图沉淀到公共包，消除未来 Web 与桌面的重复开发。
- **核心改动**：
  1. 迁入 `packages/workbench-ui/src/acp/`（`execution-view.ts`、`elicitation-form.ts`、`turn-checkpoint-model.ts`），移除其中的 `syncedTurnRanges`/`uploadFailures`/`teamAssets` 耦合；
  2. 在 `desktop/src/renderer/features/session/cloud-sync-merge.ts` 独立承接桌面云同步去重与上传失败文案逻辑；
  3. 迁入 `packages/workbench-ui/src/session/`（`session-state.ts`、`session-center.tsx`、`code-checkpoint-panel.tsx`、`prompt-queue-panel.tsx`、`agent-preflight-card.tsx`、`new-session-page.tsx`、`agent-session-page.tsx` 及 `session.css`）；
  4. 将 `desktop/src/renderer/features/session/local-session-page.tsx` 重写为薄适配壳（装配 `AgentSessionPort` + 注入桌面协作 `extensions` 槽位）；
  5. 迁移 `elicitation-form`、`execution-view`、`turn-checkpoint-model` 单测到 `packages/workbench-ui/tests/`，并新增 `standalone-web-composition.test.ts`（机器验证零协作、零 `desktop/` 依赖即可拼通单机「目录分组侧栏 + ACP 会话页 + 右栏文件/Git」）。
- **观察与验证方式**：
  - `npm --workspace @workbench/workbench-ui test` 与 `npm --workspace @workbench/desktop test` 通过；
  - `npm run dev` 验证单机会话的流式对话、工具卡、计划卡、审批/表单、待发队列、划选加对话、图片粘贴、轮次变更卡片与分栏 Diff、代码回退、知识沉淀按钮与知识反馈徽标均正常。

## 停点 5 · 样式收口、离线打包核验、全量回归与文档同步

- **目标**：完成样式总入口收口、离线包结构核验、架构文档同步与全部门禁验证，达到待验收交付标准。
- **核心改动**：
  1. 收口 `packages/workbench-ui/src/styles.css` 与 `desktop/src/renderer/main.tsx` 唯一导入，审计并清理 `desktop/` 中残余的重复公共 CSS 规则；
  2. 执行 `npm --workspace @workbench/workbench-ui pack --dry-run` 核验离线打包清单（仅含 `dist/` 与 `package.json`，不实际发布）；
  3. 更新 `AGENTS.md`、`README.md`、`docs/developer/architecture/架构总览.md` 与 `docs/developer/architecture/Agent接入架构.md`；
  4. 运行全套构建、类型、边界、项目、单测、渲染冒烟及真实 Electron 桌面冒烟（重点确认 Shiki 语法高亮 Worker 在开发与构建态均真实生效），把命令与结果记入 Task `test_evidence`，状态推进至 `待验收`。
- **观察与验证方式**：
  - 第 7 节规格中列出的全部自动化命令零报错通过；
  - 真实桌面端走通个人与团队核心路径且无控制台报错、无样式丢失、无 Worker 404。
