---
id: HC-258
title: 拆分独立工作台UI组件包
feature_area: 独立桌面协作工作台
parent_task: HC-192
decomposed_by: Antigravity
priority: P1
status: 待验收
owner: 用户（本机）
branch: harness_lody
scope: 将 desktop/ 中与团队协作无关的通用基础视图（theme/common/rendering/layout/conversation/directory）、按目录分组的会话侧栏（SessionDirectorySidebar）、单机 ACP 会话组合件（AgentSessionPage、分栏文件、轮次变更卡片与回退弹窗、待发队列、欢迎新建页、Agent 预检卡）及纯 ACP 视图投影与表单转换层（./acp）统一抽离为独立 workspace 包 packages/workbench-ui（@workbench/workbench-ui），全量公共语义化 Props 并以 React 19 为基准；desktop/ 彻底删除已迁出源码与重复样式，改为 100% 消费该包公开入口并保留本地离线零发包引用与未来 npm 发包能力；同步更新 5-workspace 依赖门禁、构建与测试脚本及架构文档。本期不搭建独立 Web 页面，不改变桌面端既有产品功能与视觉表现，不改动 contracts/、server/、agent/ 与 packages/collaboration-client/。
acceptance: 1）packages/workbench-ui（@workbench/workbench-ui）已纳入根 5-workspace 且通过本地 workspace 符号链接直接被 desktop/ 消费，无需发布 npm 包、零新增外部依赖，且保留标准 exports/files/prepack 支持离线 npm pack 与未来发包；2）desktop/src/ui/ 已彻底移除，desktop/LocalSessionPage 瘦身为消费 AgentSessionPage 的薄壳，desktop/ProjectNavigation 个人分栏直接组合 SessionDirectorySidebar，无双份组件、无双份公共样式、无旧命名过渡 alias；3）packages/workbench-ui 零 Electron/Node/@workbench/collaboration-client 依赖、TS/TSX 零 CSS 副作用导入、./contracts 子入口零 React/DOM，公共 Props 无 workspaceId/projectId/deviceId/teamAssets 等团队语义残留；4）新增无团队独立组装类型验证测试 standalone-web-composition.test.ts；5）npm run build、npm run typecheck、npm run check:boundaries -- --self-check、npm run project:check、npm run test:project、npm --workspace @workbench/workbench-ui test、npm --workspace @workbench/desktop test、node scripts/workbench/smoke-file-rendering.mjs 通过，Electron 桌面真实冒烟确认个人目录分组侧栏、ACP 对话、Shiki 代码高亮、轮次 Diff 与团队双轨均正常。
user_docs: 不涉及（内部组件分包与公开语义收敛，不改变桌面端既有用户可见功能）
developer_docs: docs/developer/spec/HC-258-拆分独立工作台UI组件包.md；docs/developer/plan/HC-258-拆分独立工作台UI组件包.md；docs/developer/todo/HC-258-拆分独立工作台UI组件包.md；docs/developer/architecture/架构总览.md；docs/developer/architecture/Agent接入架构.md
test_evidence: 2026-12-04 至 2026-12-06 停点 1 至 5 均通过。根 build、typecheck、边界自检、project:check、test:project（20/20）、公共 UI（78/78）、桌面（148/148）与文件渲染冒烟均有通过记录。后续宿主计时跳变期间的额外复跑限制见正文。离线 pack dry-run 收录 169 项，17 个入口完备。macOS Electron 开发和构建预览均完成正式窗口交互，Shiki Worker 各返回 4 个着色范围。完整命令、六条不变量复核与环境边界见正文「实施与验证证据」。
references: HC-192；HC-231；HC-257
completed_at: -
---

# HC-258 拆分独立工作台 UI 组件包

## 现状痛点

当前仓库已有另一个脚手架工程需要通过标准 ACP（Agent Client Protocol，编辑器与 Coding Agent 之间的通用协议）接入底层 Harness Code，并希望复用本仓库桌面端的前端页面能力拼装一个无团队协作能力的独立 Web 界面（后续将作为同仓库内独立启动的 Web 项目存在）。

但目前前端组件与桌面壳存在四处耦合痛点：

1. **组件与桌面宿主混在同一个包里**：[HC-231](../spec/HC-231-五层架构与多语言目录重构.md) 当初因只有 `desktop/` 一个消费方，把基础组件合并到了 `desktop/src/ui/`，外部独立工程无法直接引用，只能拷贝代码。
2. **单机核心体验散落在业务目录里**：除了 `desktop/src/ui/` 的基础组件外，ACP 事件投影（`local-execution-view.ts`）、ACP 表单转换（`elicitation-form.ts`）、单机会话主视图（`local-session-page.tsx`）、轮次代码变更卡片与分栏 Diff（`code-checkpoint-panel.tsx`）、待发队列（`prompt-queue-panel.tsx`）、分栏文件容器（`session-center.tsx`）和新建会话页（`personal-new-session-page.tsx`）都散落在 `desktop/src/renderer/features/` 里，且混入了团队知识反馈、知识沉淀按钮、团队资产诊断与云同步去重逻辑。
3. **目录分组侧栏与团队导航耦在一起**：`ProjectNavigation`（1,811 行）把“按目录折叠分组的个人会话侧栏”和“Workspace / Project / 成员分组”写死在同一个组件内，独立 Web 端无法单独复用目录分组侧栏。
4. **Props 命名带有团队与桌面历史语义**：`ProjectDock`、`ProjectScope`（强制 `workspaceId`/`deviceId`/`projectId`）、`ConversationPersonalState`、`CollaborationContextView`、硬编码 4 个协作入口的 `AppRail` 等都不适合作为无团队场景的公共组件契约。

## 解决思路与改后收益

```text
输入：现有 desktop/src/ui/ + desktop/src/renderer/features/{session,personal-sessions}/ 单机通用能力
判断：是否与团队协作/Electron 宿主无关？能否通过通用扩展槽剥离团队差异？
执行：
  1. 抽离单一事实源包 packages/workbench-ui（@workbench/workbench-ui），按域导出子入口（含 ./contracts、./acp、./session、./sidebar、./styles.css）
  2. 所有公共 Props 与组件名彻底转为无团队公共语义，锁定 React 19
  3. 桌面端删除已迁出源码与重复样式，LocalSessionPage 与 ProjectNavigation 改为薄适配/组合消费
  4. 通过根 npm workspace 本地符号链接直接引用（零发包、零新增外部依赖、离线/内网可用），并保留标准 exports/files/prepack 供未来发包
输出：一份可同时驱动 Electron 桌面端与未来独立 Web 端的公共组件包，后续升级组件只需改一处
```

改后收益：
- **杜绝重复改多处**：升级工具卡、代码高亮、轮次 Diff、计划卡、待发队列、划选批注、目录分组侧栏或主题色表时，只需修改 `packages/workbench-ui` 一处，桌面端与未来 Web 端自动同步生效。
- **开箱即拼的单机 ACP 能力**：包含基础 UI、单机会话组合件与 ACP 视图投影/表单解析（方案 B），未来独立 Web 工程只需接入传输层即可拼装完整页面，无需重写 1,500+ 行 ACP 投影代码。
- **内网与零发包友好**：同仓库直接走 npm workspace 本地链接，零新增外部依赖；不依赖私有 npm 源即可本地运行与 `npm pack` 离线分发，同时保留未来 `npm publish` 能力。

## 已确认的范围

1. **包与依赖边界**：新建 `packages/workbench-ui`（包名 `@workbench/workbench-ui`），纳入根 5-workspace；React 固定为 React 19（`peerDependencies`）；不发布 npm 包，不引入新的外部第三方依赖。
2. **包含能力（方案 B）**：
   - `./contracts`（零 React/DOM 纯数据契约与常量，供 `desktop/src/main`、`desktop/src/shared` 与前端共享）；
   - 基础视图：`theme`、`common`、`rendering`（含 Shiki Worker 可配置钩子）、`layout`（`WorkbenchLayout`、数据驱动 `WorkbenchRail`、通用 `AccountPopover`、`ConfirmDialog`、`ContextMenu`、`RenameDialog`）、`conversation`（含 `image-preview-cache`）、`directory`（原 `project`，正式公开导出 `GitDiffView`）；
   - `sidebar`：从 `ProjectNavigation` 抽出的无团队目录分组会话侧栏 `SessionDirectorySidebar`；
   - `./acp`：纯 ACP 事件投影器（`execution-view.ts`）、`elicitation` 双向表单转换（`elicitation-form.ts`）、轮次变更归位模型（`turn-checkpoint-model.ts`）；
   - `./session`：单机 ACP 会话组合件与主视图（`AgentSessionPage`、`NewSessionPage`、`AgentPreflightCard`、`SessionCentralFilePanels`、`TurnChangedFilesCard`、`TurnDiffPane`、`CheckpointRestoreDialog`、`PromptQueuePanel`）；
   - 样式：统一导出 `./styles.css`、`./theme.css` 及分模块样式；包内 TS/TSX 严禁 CSS 副作用导入。
3. **桌面端切换为唯一源消费者**：删除 `desktop/src/ui/` 与已迁出的重复组件/样式；`identity/` 迁回 `desktop/src/renderer/features/identity/`；`ProjectNavigation` 迁回 `desktop/src/renderer/features/project-navigation/` 并复用 `SessionDirectorySidebar`；`LocalSessionPage` 瘦身为消费 `AgentSessionPage` 的薄壳；同步迁移 5 套 `hc205~hc218` 预览入口与受影响单测。
4. **门禁、构建与文档同步**：更新 `scripts/workbench/check-boundaries.mjs`、`scripts/project/docs.ts`、`scripts/workbench/generate-native-theme.mjs`、`scripts/workbench/ui-preview.mjs`、`scripts/workbench/smoke-file-rendering.mjs`、`desktop/electron.vite.config.ts` 及主仓库架构文档。

## 不在本卡范围

- 搭建独立启动的 Web 应用页面、Web 后端/WebSocket 传输服务或 Web 端路由（留待后续独立任务）。
- 发布 `@workbench/workbench-ui` 到公网或私有 npm 仓库。
- 兼容 React 18。
- 修改 `contracts/`、`server/`、`agent/`、`packages/collaboration-client/`、`packages/acp-runtime/` 或 `packages/harness-acp/` 的线上/运行时行为。
- 改变桌面端既有产品功能、视觉呈现或本地持久化文件格式（`PersonalStore` / `LocalConversationStore` / `local-execution-grants`）。

## 关联文档

详见[规格](../spec/HC-258-拆分独立工作台UI组件包.md)、[计划](../plan/HC-258-拆分独立工作台UI组件包.md)、[清单](../todo/HC-258-拆分独立工作台UI组件包.md)，以及[HC-231 五层架构规格](../spec/HC-231-五层架构与多语言目录重构.md)、[架构总览](../architecture/架构总览.md)与[Agent 接入架构](../architecture/Agent接入架构.md)。

## 实施与验证证据（2026-12-04 至 2026-12-06）

在主仓库现有 `harness_lody` 工作区以「用户（本机）」认领。实施基线为 `b593d0e748a5a1211758cb49c3e3c343fd67cbbb`。迁移前的忽略目录 `packages/workbench-ui/{dist,node_modules}` 保存在本机 `/private/tmp/hc258-legacy.R0Apkx`。本次变更及已有四件套留在当前工作区，`completed_at` 由验收后的归档流程登记。

### 停点 1 · 工作区与基础渲染

- `npm run build`、`npm run typecheck`、`npm run check:boundaries -- --self-check` 和 `node scripts/workbench/smoke-file-rendering.mjs` 退出码均为 0。边界夹具验证五个 workspace 及公开入口。文件冒烟验证文件图标、引用与 Markdown 预览。
- `npm install --offline --ignore-scripts --no-audit --no-fund` 完成。与基线锁文件比较只新增公共 UI workspace 及其本地链接，既有外部节点、版本和解析来源一致。根锁没有 `extraneous` 或 `file:` 依赖。原生主题改读公共 `colors.css`，生成结果与基线一致。

### 停点 2 · 对话、目录文件与布局

- `npm --workspace @workbench/workbench-ui test` 通过 36/36，`npm run build` 与 `npm run typecheck` 退出码为 0。
- 隔离 Electron 开发窗口完成登录、创建个人会话、原生目录选择链路、ACP 流式回复、Shiki 着色、头像浮层主题切换、右栏 Git 变更与中央文件分栏。Vite 固定预构建依赖后，首次着色无需重载窗口。证据位于本机 `/private/tmp/hc258-native.zlskxH/evidence.json`。

### 停点 3 · 目录分组侧栏与桌面双轨

- `npm --workspace @workbench/workbench-ui test` 通过 43/43。`node --no-warnings --experimental-loader ./scripts/typescript_loader.mjs --test desktop/tests/workbench-dual-shell.test.ts desktop/tests/personal-sessions-model.test.ts` 通过 22/22。`desktop/src/ui/` 已移除。
- 隔离开发窗口完成目录展开与折叠、置顶、个人会话菜单注入「发布到项目…」及个人／团队轨切换。证据位于本机 `/private/tmp/hc258-native.p33i68/evidence.json`。

### 停点 4 · ACP 投影与单机会话组合

- `npm --workspace @workbench/workbench-ui test` 通过 78/78，`npm --workspace @workbench/desktop test` 通过 148/148。`npm run build` 和 `npm run typecheck` 退出码为 0。`standalone-web-composition.test.ts` 同时通过类型检查与实际 React 装配，覆盖目录侧栏、ACP 会话页和文件/Git 右栏。外部端口由测试提供。
- 隔离开发窗口通过 ACP 工具审批、结构化表单、计划卡、待发队列增删、划选加对话、PNG 粘贴并发送为 ACP 图片块。团队绑定会话显示知识沉淀入口与固定版本反馈徽标，反馈从本地服务夹具确认。普通 Git 目录允许查看轮次 Diff。专用临时 Git 工作树完成回退预览、原生确认链路和实际文件还原，夹具原工作目录内容一致。证据位于本机 `/private/tmp/hc258-native.K1pTYP/evidence.json`。
- 同步了两处既有测试断言。双轨菜单检查现有团队资产入口和导航元数据。使用原始 `HEAD` 源码复现 HC-239 断言问题后，测试按现有执行行为分别检查首轮空历史、后续恢复历史、当前轮团队块、请求 ID 和轮次 ID。

### 停点 5 · 最终命令与发布包结构

| 命令 | 最终结果 |
| --- | --- |
| `npm run build` | 五个 workspace 构建完成。Electron 渲染输出包含独立 `worker-L4Y61Li0.js`。 |
| `npm run typecheck` | 五个 workspace 类型检查通过，包括桌面五套预览入口。 |
| `npm run check:boundaries -- --self-check` | 五个 workspace、公开入口、宿主隔离、已退役路径及正负例夹具通过。 |
| `npm run project:check` | 根包边界、文档、任务看板和版本一致性通过。旧组件文件链接已指向迁移后的文件。 |
| `npm run test:project` | 20/20 通过。 |
| `npm --workspace @workbench/workbench-ui test` | 78/78 通过，含独立装配类型测试。 |
| `npm --workspace @workbench/desktop test` | 停点 5 首轮 148/148 通过，含云同步去重、上传失败适配与轮次回退。后续复跑出现 Git 超时，定向复查 4/4 通过。 |
| `node scripts/workbench/smoke-file-rendering.mjs` | 文件图标、引用与 Markdown 预览通过。 |
| `node scripts/workbench/smoke-directory-confirmation.mjs` | 通过。覆盖目录缺失、确认、取消、失败、宿主异常与草稿保留，核对 Project 本机历史读取。 |
| `npm --workspace @workbench/workbench-ui pack --dry-run --json --offline` | 仅 `dist/` 与 `package.json`，共 169 项。17 个公开入口均存在，CSS 相对引用、`dist/styles.css` 和同级 Worker 文件均核对通过。 |

真实 Electron 42.3.0 在 macOS x64 使用隔离用户目录。两个启动路径均走通个人新建会话、目录分组、ACP 流式回复和工具卡、审批与表单、待发队列、划选批注、PNG、Git 文件树和中央文件、轮次 Diff、浅深色与个人／团队切换。采集到的 Renderer 异常和 Worker 404 均为 0。两次均观察到 Shiki Worker 回包和代码块的语法着色节点。

| 启动命令 | Worker 与回包 | 本机证据 |
| --- | --- | --- |
| `npm run dev` | `worker.js?worker_file&type=module`，4 个着色范围 | `/private/tmp/hc258-native.0XZxXk/evidence.json` |
| `npm --workspace @workbench/desktop run preview` | `file://…/assets/worker-L4Y61Li0.js`，4 个着色范围 | `/private/tmp/hc258-native.Gdr83J/evidence.json` |

### 六条不变量复核

1. 桌面通过 `@workbench/workbench-ui` 公开入口消费公共组件与数据。`desktop/src/ui/` 已物理删除并列入防回流检查，旧公共文件与样式已随迁移移出桌面。
2. `AgentSessionPage` 承担单机会话视图。`LocalSessionPage` 绑定桌面执行范围，并注入元信息、附件、知识、团队诊断与云同步显示。
3. `ProjectNavigation` 的个人轨直接组合 `SessionDirectorySidebar`。目录分组、置顶、归档、搜索与菜单测试通过。
4. 图片限制、待发队列、轮次快照及通用执行类型来自 `/contracts`。桌面共享层直接复用。纯契约另以 TypeScript 的 `ES2022` 标准库及空外部类型集独立编译通过。
5. `theme/colors.css` 提供公共语义色和强调色。桌面正式渲染入口统一加载 `styles.css`，TS/TSX 无副作用 CSS 导入。公共侧栏包含减少动态效果规则，原生主题生成结果校验一致。
6. 公共 UI 源码隔离 Electron、Node、协作客户端、特定 Agent 适配器、桌面全局对象和 ACP 运行入口。`/acp` 及 `/session` 通过 `@workbench/acp-runtime/types` 导入类型。主进程、preload 与共享层仅消费 `/contracts`。

### 验证环境与待复核项

- 桌面使用真实 Electron、实际 ACP 子进程、Git 与正式 IPC。身份及知识反馈使用 loopback 服务夹具，文件夹选择和原生确认固定为临时测试目录。真实模型、目标 Java/TDSQL 与 Windows 环境留待对应集成验收。
- 停点 5 首轮桌面全量通过 148/148。随后宿主计时出现约一小时的跳变，追加的全量复跑出现 Git 快照超时，最后一次为 147/148。独立执行 `node --enable-source-maps --no-warnings --experimental-loader ./scripts/typescript_loader.mjs --test desktop/tests/code-checkpoints.test.ts` 通过 4/4。Git 快照实现与生产时限保持原值。见本机 `/private/tmp/hc258-checkpoints-final.log` 和 `/private/tmp/hc258-desktop-tests-5.log`。
- 可用的开发态核心交互证据采自减少动态效果规则归并前，生产预览核心交互证据采自归并后。后续开发态附加复跑在 Electron 启动阶段超时。停点 4 开发态和停点 5 较早的构建预览均另外通过团队知识反馈与临时工作树回退。本次采用构建、边界检查、目录确认冒烟和已取得的两种启动路径实测完成交接。
- `openwiki code --update --print` 返回 127，当前环境缺少 `openwiki` 命令。正式架构源文档已同步，OpenWiki 生成页待具备工具后刷新。
