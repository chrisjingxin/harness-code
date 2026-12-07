# HC-258 拆分独立工作台 UI 组件包 — 执行清单（Todo）

> 所属任务：[HC-258 任务](../task/HC-258-拆分独立工作台UI组件包.md) · 行为规格：[HC-258 规格](../spec/HC-258-拆分独立工作台UI组件包.md) · 实施计划：[HC-258 计划](../plan/HC-258-拆分独立工作台UI组件包.md)

## 停点 1 · 包骨架、`./contracts`、基础渲染层与 5-Workspace 门禁

- [x] 清理本地工作树中遗留的历史未跟踪目录 `packages/workbench-ui/{dist,node_modules}`。
- [x] 新建 `packages/workbench-ui/package.json`（包名 `@workbench/workbench-ui`、版本与根 `VERSION` 一致、完整 `exports`、`files: ["dist"]`、`prepack`、`watch`、React 19 `peerDependencies`、零新增外部依赖）、`tsconfig.json` 与 `scripts/copy-assets.mjs`。
- [x] 在 `packages/workbench-ui/src/contracts/` 建立零 React/DOM/Node 纯契约导出（`scope.ts`、`draft.ts`、`execution.ts`、`prompt-queue.ts`、`code-checkpoint.ts`）。
- [x] 迁入 `theme/`、`theme.css`、`common/`（含 `formatShortTime` 与 `directoryBasename`）、`rendering/`（含 `highlight-service.ts` 的 `configureSyntaxHighlight` 可选钩子），并删除 `desktop/src/ui/{theme,common,rendering}` 与 `desktop/src/ui/theme.css`。
- [x] 更新根 `package.json`（5-workspace 清单与 `dev` 前置构建）、刷新根 `package-lock.json`（确认无 `extraneous`、无新增外部包）。
- [x] 更新 `scripts/workbench/check-boundaries.mjs`（5-workspace 允许矩阵、移除 `packages/workbench-ui` 退役拦截、新增 `workbench-ui` / `contracts` / 零 CSS 副作用 / `desktop/{main,preload}` 静态隔离校验与 `selfCheck` 夹具）。
- [x] 更新 `scripts/project/docs.ts`、`scripts/workbench/generate-native-theme.mjs`、`scripts/workbench/ui-preview.mjs`、`scripts/workbench/smoke-file-rendering.mjs`。
- [x] 更新 `desktop/package.json`、`desktop/electron.vite.config.ts`（`main` `externalizeDepsPlugin.exclude` 与 `renderer` `optimizeDeps.exclude`），并将 `desktop/src/shared/` 公共常量与 DTO 改为从 `@workbench/workbench-ui/contracts` 复用。
- [x] 停点 1 验证：`npm run build`、`npm run typecheck`、`npm run check:boundaries -- --self-check`、`node scripts/workbench/smoke-file-rendering.mjs` 通过。

## 停点 2 · 对话、目录文件与布局核心组件公共语义化迁移

- [x] 迁入并公共语义化 `packages/workbench-ui/src/conversation/`（含 `image-preview-cache.ts`）：`ConversationScope`、`ConversationFileTarget`、`ConversationViewState`、`ConversationViewChange`、`ConversationMentionCandidate`。
- [x] 迁入并公共语义化 `packages/workbench-ui/src/directory/`（原 `desktop/src/ui/project/`）：`DirectoryDock`、`FileTab`、`FilePanel`、`GitDiffView`（公开导出）及 `DirectoryScope` 等类型。
- [x] 迁入并公共语义化 `packages/workbench-ui/src/layout/`：`WorkbenchLayout`（`WorkbenchHeaderContext`）、数据驱动 `WorkbenchRail`、通用 `AccountPopover`、`ConfirmDialog`、`ContextMenu`、`RenameDialog`。
- [x] 将 `desktop/src/ui/identity/` 迁至 `desktop/src/renderer/features/identity/`，确保 `@workbench/workbench-ui` 零 `@workbench/collaboration-client` 依赖。
- [x] 物理删除已迁出的 `desktop/src/ui/{conversation,project,layout}`，全量更新 `desktop/src/renderer/**` 及 `hc205`/`hc206`/`hc207` 预览入口的导入与公共 Props。
- [x] 迁移 `annotations-codec`、`image-sizing`、`timeline-model`、`composer-context-ui` 测试到 `packages/workbench-ui/tests/` 并同步更新断言。
- [x] 停点 2 验证：`npm --workspace @workbench/workbench-ui test`、`npm run build`、`npm run typecheck` 通过。

## 停点 3 · 抽离目录分组侧栏 `SessionDirectorySidebar`，桌面双轨侧栏组合复用

- [x] 在 `packages/workbench-ui/src/sidebar/` 实现 `SessionDirectorySidebar`、`model.ts`（`groupSessionsByDirectory`、`partitionSessions`、`planSessionMenu`、`planDirectoryGroupMenu`）、`types.ts` 与 `sidebar.css`。
- [x] 编写 `packages/workbench-ui/tests/session-sidebar.test.ts`，覆盖目录折叠分组、置顶、归档、搜索与含已归档、右键菜单与 `getExtraSessionMenuItems` 扩展项、删除置灰与确认弹窗规则。
- [x] 将团队双轨导航 `ProjectNavigation` 与 `members.ts` 迁入 `desktop/src/renderer/features/project-navigation/`，其「个人」分栏改为直接组合 `<SessionDirectorySidebar />`，分离纯团队样式至 `project-navigation.css`。
- [x] 删除 `desktop/src/ui/` 残留文件与目录，适配 `hc217`/`hc218` 预览入口及 `desktop/tests/workbench-dual-shell.test.ts`。
- [x] 停点 3 验证：确认 `desktop/src/ui/` 已彻底消失，`npm --workspace @workbench/workbench-ui test` 与 `desktop/tests/workbench-dual-shell.test.ts` 通过。

## 停点 4 · 迁入 `./acp` 投影层与 `./session` 单机会话组合件，`LocalSessionPage` 瘦身

- [x] 迁入 `packages/workbench-ui/src/acp/`（`execution-view.ts`、`elicitation-form.ts`、`turn-checkpoint-model.ts`），剥离 `syncedTurnRanges`、`uploadFailures`、`teamAssets` 耦合。
- [x] 在 `desktop/src/renderer/features/session/cloud-sync-merge.ts` 实现桌面云同步去重与上传失败文案适配，并保留/补充桌面单测。
- [x] 迁入 `packages/workbench-ui/src/session/`（`session-state.ts`、`session-center.tsx`、`code-checkpoint-panel.tsx`、`prompt-queue-panel.tsx`、`agent-preflight-card.tsx`、`new-session-page.tsx`、`agent-session-page.tsx`、`session.css`），并从 `desktop/src/renderer/features/{session,personal-sessions}/` 物理删除已迁出文件。
- [x] 将 `desktop/src/renderer/features/session/local-session-page.tsx` 重写为薄适配壳：适配 `AgentSessionPort`，通过 `extensions` 注入 `headerBar`、`attachmentsSlot`、`KnowledgeDraftButton`、`withKnowledgeToolFeedback`、`renderHistoryReferences`、`teamAssets` 诊断与 `knowledgeStatus`。
- [x] 迁移 `elicitation-form`、`execution-view`、`turn-checkpoint-model` 测试至 `packages/workbench-ui/tests/`，并新增 `packages/workbench-ui/tests/standalone-web-composition.test.ts` 验证零协作/零 `desktop/` 依赖独立拼装通过。
- [x] 停点 4 验证：`npm --workspace @workbench/workbench-ui test`、`npm --workspace @workbench/desktop test`、`npm run build`、`npm run typecheck` 通过。

## 停点 5 · 样式总入口收口、离线包核验、全量检查与文档同步

- [x] 核对并收口 `packages/workbench-ui/src/styles.css` 与 `desktop/src/renderer/main.tsx` 唯一导入，清理 `desktop/` 中重复公共样式（拆分 `remote-session.css` 与精简 `personal-sessions.css`）。
- [x] 运行 `npm --workspace @workbench/workbench-ui pack --dry-run`，确认离线打包产物仅含 `dist/` 与 `package.json` 且不发布 npm 包。
- [x] 同步更新主仓库 `AGENTS.md`、`README.md`、`docs/developer/architecture/架构总览.md` 与 `docs/developer/architecture/Agent接入架构.md`。
- [x] 执行全套检查：`npm run build`、`npm run typecheck`、`npm run check:boundaries -- --self-check`、`npm run project:check`、`npm run test:project`、`npm --workspace @workbench/workbench-ui test`、`npm --workspace @workbench/desktop test`、`node scripts/workbench/smoke-file-rendering.mjs`。
- [x] 启动真实 Electron 桌面（`npm run dev` 及生产构建预览）完成核心交互冒烟（重点验证 Shiki 语法高亮 Worker、个人目录分组侧栏、ACP 对话与工具卡、轮次 Diff、划选加对话、图片粘贴、浅/深色主题与团队双轨切换）。
- [x] 将完整验证命令、输出摘要与未验证项写回 `HC-258` Task `test_evidence`，状态更新为 `待验收`（不自动归档，等待验收复核）。
