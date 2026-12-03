---
id: HC-245
title: 团队技能与MCP配置分发
feature_area: 独立桌面协作工作台
parent_task: HC-192
decomposed_by: Antigravity
priority: P0
status: 待验收
owner: 用户（本机）
branch: harness_lody
scope: 在 Workspace 层维护团队级 Skills 与受控 MCP Server 配置目录（区分个人本机配置与团队共享资产）；成员可提议上传 Skill 包或登记受控 MCP 端点，经结构校验与静态安全扫描（防路径穿越、隐蔽外发指令与明文密钥）并由管理员审核发布；成员本机可一键订阅启用并通过既有 ACP 会话配置透传给本机 Agent。
acceptance: 开发者提交 Skill 包或 MCP 配置后进入待审核，命中高危安全规则时被拦截并展示具体风险项，未审核条目不进入他人目录；管理员审核发布后，同团队成员在资产页一键启用，下一轮本机 ACP 会话实际加载该 Skill/MCP；管理员停用或下架后成员收到更新提示且不再自动透传。
user_docs: docs/user/独立桌面工作台.md
developer_docs: docs/developer/spec/HC-245-团队技能与MCP配置分发.md；docs/developer/plan/HC-245-团队技能与MCP配置分发.md；docs/developer/todo/HC-245-团队技能与MCP配置分发.md；docs/developer/architecture/团队资产分发.md；docs/developer/project/团队资产部署.md
test_evidence: 2026-12-03目录/提示维护5项定向状态检查、desktop类型/构建与边界通过，待统筹原生CUA复核；已部署服务Java101项及两账号真实MCP成功证据沿用，完整平台/目标环境矩阵归HC-204
references: docs/developer/architecture/个人与团队协同用户旅程.md；docs/developer/task/HC-234-桌面通用能力上移与ACP收口.md；docs/developer/task/HC-240-Workspace角色管理.md；docs/developer/task/HC-241-知识分级与审核沉淀.md
completed_at: -
---

# HC-245 团队技能与MCP配置分发

## 当前阶段

**2026-12-03 维护修复当前：资产目录自动校准与会话黄条收敛已完成前端实现及必要检查，等待统筹源码复核和一条原生CUA正常路径；整卡仍为待验收。本轮未操作用户桌面/服务器，也没有重跑已通过的真实MCP流程。**

**2026-12-03 当前：A/B/C 本期实现及必要隔离验证已由统筹复核通过，整卡保持待验收。实现已提交并推送为 `fcb381d0`，本日经用户明确授权部署到既有演示服务器；健康检查、38表结构、原30表1007条记录内容保留，以及真实账号提交与待审查询均通过。已接通资产提议/审核/固定版本、本机订阅配置、正式发送中的技能读取与受控 HTTP MCP 调用，以及配置变化后的继续对话；真实模型自主效果、Windows、目标 TDSQL/完整中间件和完整组合矩阵仍留 HC-204。** 下列设计审查记录保留阶段历史，不能据其“尚未实施”或“尚未部署”表述覆盖当前状态。

2026-11-23 结合企业级多团队协作演进需求拆解立项，当时待认领。

2026-12-01 用户在 lody 统筹要求“开发 245 吧，老规矩”。统筹已登记用户（本机）/`harness_lody`/进行中，由左侧独立实施对话完成实际源码接点调研与[同名 Spec](../spec/HC-245-团队技能与MCP配置分发.md)，初次交付在 Spec 阶段停下回调。

同日统筹按六项收窄意见审查通过 Spec，批准通用本机重配、最小审核/回执抽取与保数据表改名/五表、私有通知全读取权限及 Spec 第 11 节具名公共装配。当前已修订 Spec，并顺序建立[同名 Plan](../plan/HC-245-团队技能与MCP配置分发.md)、[同名 Todo](../todo/HC-245-团队技能与MCP配置分发.md)，**Plan/Todo 待统筹审查派发；尚未进入实施**。三个可观察工作包为 A 团队提议/扫描/审核与版本服务，B 资产中心与本人本机订阅/配置，C 正式发送与真实 Skill/MCP 消费；准备进入的第一停点为 A。

已确认方案：本机凭据文件经原生选择器由主进程导入并加密，renderer 不收发秘密；单一版本化静态规则由本机与服务端分别执行；订阅按本机账号/Workspace 生效，不做单会话覆盖。Skill 经当前会话 MCP 目录和只读工具真正交付正文；纯 Skill/目录变化不重建原生会话、不轮换 context token，只有最终实际 MCP setup 不同才在当前 BoundSession 内重配，并保留 model/mode、监听器、队列和其他共享会话。重配先于本轮材料装配，用户文本/历史各一次；原回执 action/指纹/响应/事务保留，表改名只在明确运维步骤中执行。具体约束见 Spec 第 7.2/7.3/8.2/8.3/9～12 节。

当前只修改过程文档与生成看板，未写生产代码、执行 DDL 或启动任何服务/Agent/桌面；保留统筹认领、看板和同期调度记录，不提交、推送或归档。

本阶段验证：`git diff --check`、`npm run docs:check`、`npm run tasks:check` 通过。Task 文档接点更新后首次任务检查提示看板过期，已用 `npm run tasks:sync` 同步并复核通过；这不是生产代码验证，未运行构建、类型、数据库、Agent 或 Electron 冒烟。

Plan/Todo 文档阶段复核：修订 Spec、顺序建立 Plan/Todo 后再次同步看板，diff/docs/tasks 检查均通过，四文档 35 个本地链接目标均存在。A/B/C 实施项均未执行，只有停点 0 文档项完成；按本轮要求向 lody 提交文档审查后停止。

## 要解决的问题

- 当前团队已有“文档型”知识（规约、经验、术语），但企业研发日常高度依赖“可执行型”资产——如团队代码审查 Skill、单测规范 Skill、内网日志/监控/工单系统的 MCP Server。
- 新人入职或换电脑时，仍需要手工拷贝配置、逐个排查环境变量，一旦有成员写出存在危险命令或携带明文密钥的 Skill，直接分发会在全团队扩散。

## 预期使用过程

```text
提议与上架：
  输入：开发者打包上传 Skill 包或填写受控 MCP 配置提议
  判断：执行结构校验 + 静态安全扫描（路径穿越、危险指令、外发风险、明文密钥）
  执行：命中高危阻断并列明原因；通过后进入“待审核”列表，由 Workspace 管理员审核发布

订阅与生效：
  输入：同团队成员在“团队资产中心”浏览已发布 Skills 与 MCP 目录并点击“订阅启用”
  执行：桌面端拉取/物化已审核 Skill 到本机隔离目录，并将已启用的团队 MCP 随既有 ACP 会话配置透传给本机 Agent
  输出：下一轮对话中 Agent 直接使用团队工具与技能；管理员更新或下架后成员同步刷新
```

## 已确认的范围

1. **个人与团队资产分层清晰**：本机原有的个人自定义 Skill / MCP 保持本地私有不受影响；团队资产归属 Workspace，支持版本化与按适用的团队仓库标签筛选。
2. **提议 → 安全扫描 → 管理员审核**：任何成员可提议，但未审核条目对其他人不可见；结构校验（如必须含规范 `SKILL.md`、禁止 `..` 与符号链接）与静态安全扫描不通过则阻断提交或强制人工高危确认。
3. **本机主动订阅与隔离物化**：成员在自己桌面自主勾选需要启用的团队 Skill 与 MCP（或采纳团队推荐默认集），不未经同意强行覆盖成员本机个人配置；通过 `HC-234` 已交付的通用 ACP 会话 MCP 透传通道注入当前会话。
4. **生命周期更新与下架**：团队资产发布新版本或被管理员停用/下架时，通过轻量通知提示成员更新；已下架条目在后续新轮次停止自动透传。

## 不在本卡范围

- 纯文档形态的团队规约、经验、术语：HC-241。
- 面向外部公网无鉴权任意抓取第三方未审核插件市场自动安装。
- 在云端容器内替员工托管运行本机 MCP 进程（本机类工具仍在用户本机或通过企业既有内网网关访问）。

## 职责与前置

- 本卡全栈实施：服务端（`contracts/` + `server/` + `packages/collaboration-client/`）负责团队 Skill 包与受控 MCP 目录的存储、版本、安全扫描门禁与审核流接口；桌面端负责资产中心界面、上传预检、审核差异展示、本机 Skill 缓存目录物化以及向既有 `LocalAcpSessionSetup` 装配启用的 MCP/Skill。
- 依赖 [HC-234](HC-234-桌面通用能力上移与ACP收口.md) 的通用 ACP MCP 透传能力与 [HC-240](HC-240-Workspace角色管理.md) 的管理员角色。

## 原待定问题（已经统筹审查确定）

1. MCP 个人鉴权采用结构化具名槽，本机 JSON 由原生选择器导入主进程并以 safeStorage 加密，首版不接 OAuth、不向 renderer 或协作服务回传秘密；见 Spec 第 6 节。
2. 静态规则维护于唯一 `contracts/rules/team-assets.rules.json`，本机预检与服务端强制扫描解释同一规则并以同源夹具对齐，边界限于本卡资产；见 Spec 第 5 节。
3. 订阅是本机账号/Workspace 级，不做单会话覆盖、不强制全员启用；已有会话仍按创建时团队绑定使用，首版固定版本主动更新；见 Spec 第 3/8/9 节。


## 停点 A 交付记录（2026-12-01）

### 已实施范围

- 唯一线上 Schema/OpenAPI/fixture：Skill 文本文件表、受控 HTTP/预装 stdio 模板、固定版本与私人提议/审核/resolve、元数据分页和受限扫描错误。列表不返回多包正文；详情只按具名条目读取。
- 单一 `contracts/rules/team-assets.rules.json` 由 TS 与 Java 独立解释；结构/路径/大小/摘要、明文凭据、下载执行和隐蔽外发的明确模式，高危阻断、review 风险逐项确认，报告只给固定说明/字段索引/行号，不回显命中秘密。扫描不运行模型、脚本或访问 MCP 目标。
- Java 资产服务/Store/Controller、真实成员与管理员、团队锁、基线与作者成员版本、退回重提、不可变发布/下架与理由、同事务回执和通知；协作客户端具名方法/类型/状态守卫和错误报告出口。
- 从知识服务抽出最小 ProposalTransitions 和 WorkspaceOperationRequests，迁移 KnowledgeAppService/KnowledgeWorkflowService 的全部回执调用，删除旧 once。旧 action/指纹算法/响应/唯一约束和权限先后不变，不留 alias/双表。
- 唯一 schema.sql 实际 38 表：保数据回执表改名并新增五资产表，Foundation 只读核验且拒绝旧表残留；部署说明包含停旧写入、备份核对、显式 RENAME/建五表、匹配服务部署与只读结构/原回执检查。
- 复用同一 outbox/轻量通知和 Inbox 来源。资产审核只向作者/管理员写入，Workspace after、用户 afterForUser/afterInWorkspace、latestCursor 及 SSE/Inbox 读取重新按现态权限过滤；原公开项目/任务/知识事件不改。桌面仅补既有 Inbox 对新事件的刷新条件，没有开发 B 的页面/主进程或 C 的运行时/发送器。

### 必要验证与证据

| 检查 | 结果与证据 |
| --- | --- |
| client 类型/构建 | `npm --workspace @workbench/collaboration-client run typecheck` / `run build` 通过；单一规则按构建复制，生成副本忽略。 |
| 纯消费方类型 | `npm --workspace @workbench/desktop run typecheck` 通过；build 收口结果补在下方阶段检查，不代表操作过正式窗口。 |
| TS 规则 | 根 TS loader 执行 `packages/collaboration-client/tests/team-assets-validation.test.ts`，9/9 通过；合法 Skill、路径逃逸、明文值、隐藏外发、下载执行、受控 HTTP 槽及敏感头字面值、HTTP控制字符和stdio参数中的绝对本机路径；报告不含样例秘密。 |
| Java 构建/规则 | `JAVA_HOME=<临时JDK21> MAVEN_EXECUTABLE=<临时Maven3.9.11> MAVEN_ARGS='-Dmaven.repo.local=<临时既有缓存> -Dtest=TeamAssetScannerTest' npm run server:build` 通过；1 个定向测试读取同一9个语义夹具，摘要/结论匹配，无全库测试。日志 `/private/tmp/hc245-tools/build.log`，Surefire 报告位于 server/target/surefire-reports。 |
| 线上契约 | `npm run contracts:smoke`、`JAVA_HOME=<临时JDK21> npm run server:contracts` 均通过，含新增请求与拒绝秘密额外字段。日志 `/private/tmp/hc245-tools/node-contracts.log`、`java-contracts.log`。 |
| 边界 | `npm run check:boundaries -- --self-check` 通过；最终 diff/docs/tasks/project 检查见下方收口结果。 |
| 隔离真实主路径 | `scripts/workbench/run-team-assets-smoke.sh` 退出0。证据 `/private/tmp/hc245-live.VQhmwb/team-assets-evidence.json`、`state.tsv`，原运行汇总 `/private/tmp/hc245-tools/live-smoke.log`。真实 Java/MySQL/HTTP 与4账号，非 mock 服务。 |
| 原回执保留 | 基线 jar 中旧 schema 原字节与派发 HEAD 275c9a6 一致；旧服务先通过真实知识请求落回执，退出旧服务后显式 RENAME/建五表，新服务同一请求逐字重放。receipt-before/after.json 的 action、requestId、actor、Workspace、fingerprint 和 response 完全相同；实际38表、旧名表数0。 |
| 发布与隐私 | 提交→管理员批准→另一成员目录与 resolve ready；高危服务端直交返回安全报告，未确认 MCP review 风险不能批准；下架后 resolve withdrawn 且固定正文不变。其他开发者/降级管理员看不到私人提议详情、Workspace/用户通知分页及两种 SSE、Inbox。 |

首次 server build 发现 KnowledgeAppService 的3个原 once 调用遗漏，已迁移共用回执并重建通过；契约初次严格检查指出 scanReport 条件分支缺本地 properties，已修正。临时 JDK/MySQL 缓存只剩目录，首次下载漏查架构取到 ARM 版本无法执行，已换执行环境 x64 版本；所有工具均在 /private/tmp，无系统安装或用户数据库修改。Maven 下载依赖与格式化工具也仅存临时/既有缓存，未新增产品依赖。

### 范围与下一步

A 的代码与必要证据完成，待统筹审查后派发 B「资产中心与本人本机订阅/配置」。C 的正式 Skill 正文交付、MCP 实际调用与 BoundSession 重配尚未实施，不能称为“下一轮已加载”。未启动 Electron/Agent、未操作或重启正式 A/B、未碰线上/用户现库、真实个人凭据/配置/项目记忆；脚本只停止自己的临时 Java/MySQL并删除临时 JDBC 密码文件。

本次没有逐项跑退回/改版/仓库组合、角色竞争、多实例或双平台完整矩阵；这些不因正常路径通过被视为已验，完整回归与目标TDSQL/中间件归HC-204。新增 Java 格式整理与注释仅改善可读性，不改变已验证路径；最终构建仍以当前源码收口。保留共享工作区已有调度/文档改动，未提交、推送、归档、升版或切分支。


### A 收口检查

当前源码的服务端构建及9个同源规则样本（TS 9/9、Java 1个定向测试遍历9样本）通过，client 类型/构建与 desktop 类型/构建通过。Node/Java 同组126条契约夹具均符合各自预期；`npm run project:check`、`npm run check:boundaries -- --self-check`、`git diff --check` 通过，38个本地文档链接有效。静态复核补齐HTTP控制字符和stdio `--config=绝对路径` 的一致阻断；仅重跑对应定向规则/受影响构建，合法发布路径的隔离证据复用，不再扩矩阵。

回执与通知共同守卫的diff已复核，A范围外未修改 packages/acp-runtime 或 desktop main/preload/shared；仅现有 Inbox 事件刷新消费新增类型。新增架构与部署说明、用户进度说明和README实际表数已同步。临时Java/MySQL已退出，JDBC密码文件已删除；证据目录保留供统筹查看。A完成后按约定回调lody，停止等待B派发。


## 停点 B 交付记录（2026-12-02）

A 经 lody 统筹复核通过后明确派发 B。本轮保留当前共享工作区及统筹同期记录，按 Plan 第4节实施；没有重复 A 的迁移/权限全套，没有改 acp-runtime、workbench-context 或 sendBound。

### 本轮可观察行为

- 「管理与设置 → 团队资产中心」复用现有主题、字体、按钮、Markdown/代码/Diff 组件；已发布目录可按名称/类型/团队仓库筛选，提议/审核同页，显示可读名称、固定版本、状态、材料、基线差异、规则说明和退回理由。收件箱资产审核只定位同一详情，保留中央对话和右侧文件/Git。
- Skill 由原生文件夹选择固定原文；拒绝链接/特殊文件/无效文本/超限，按同一 Schema/规则预检。页面只持选择句柄和相对包内容，不接收真实磁盘路径；上传复用当前身份客户端，结构/扫描失败不上传共享目录。
- origin/账号/Workspace/资产固定版隔离的本机缓存及订阅；扫描/摘要/文件表核对后整包原子 ready，迟到身份回包不能登记。本机准备时逐级拒绝缓存父目录链接；固定文件被改动后暂停，显式重新准备才修复。目录切换保留有效团队数据，退团排在同团队写入之后只清本卡目录；注销/换号/销毁撤销临时选择，已有个人 Skill/MCP、team.md/personal.md 不被覆盖。
- MCP 本机配置使用原生 JSON 文件选择器，槽/大小/单行值校验后 safeStorage 加密。密文按固定版隔离，页面只见槽及状态；读回在 main 短期解密核对，不把损坏密文称为准备完成。安全存储不可用或 Linux basic_text 不明文降级。原始导入文件由本人管理，不被删除或上传。
- stdio 只原生选择模板同名的预装直接可执行入口，核对绝对路径、无链接/硬链接、程序格式头和可执行权限，原生确认固定参数并复核文件身份；不下载/安装/运行候选程序，不允许 shell/解释器脚本冒充入口。页面不收发真实程序路径。
- 本机启用、停用、主动换固定版本、凭据导入/清除及入口确认均为真实本机操作。B 显示“本机已准备，尚未交给 Agent”或缺失配置；实际 MCP setup 合并、HTTP能力、名称/总数冲突与 Agent 加载状态仍在 C，不写成功占位或第二套发送器。

### 必要验证

| 检查 | 实际结果 |
| --- | --- |
| 受影响类型与构建 | client typecheck/build，desktop typecheck/build 通过。日志 `/private/tmp/hc245-tools/b-client-type.log`、`b-client-build.log`、`b-typecheck.log`、`b-build-final.log`。 |
| 本机关键检查 | `node --no-warnings --experimental-loader ./scripts/typescript_loader.mjs --test desktop/tests/team-assets.test.ts`，5/5 通过：无链接快照/固定字节与篡改暂停修复；秘密密文/返回形状/损坏与存储不可用；迟到身份与退团清理；父目录链接拒绝；stdio同名原生入口确认/脚本拒绝与变动暂停。日志 `b-unit-final.log`。单测安全存储使用注入 AES 夹具，stdio仅造格式头且从未启动，不冒充真实stdio连接。 |
| 工程边界 | `npm run check:boundaries -- --self-check` 通过，日志 `b-boundaries.log`；diff/docs/tasks 收口见下段。 |
| 隔离真实服务/桌面 | 复用 A 的隔离38表数据，只启动自己临时 Java/MySQL，服务 `http://127.0.0.1:54952`；独立 profile `/private/tmp/hc245-b-desktop.aSSTzt`，正式桌面构建通过受限 preload/IPC 消费。服务证据根 `/private/tmp/hc245-b-live.LNKdlf`。 |
| 原生 CUA 核心路径 | 演示登录 → 资产中心登记“隔离资产演示”HTTP模板及 TEAM_TOKEN槽 → 提交待审 → Inbox“团队资产审核”定位同页 → 两项风险各自勾选/审核说明 → 批准固定v1 → 成员主动订阅 → 缺失槽 → 原生选择演示JSON → “本机已准备，尚未交给 Agent”。实际 AX/截图见本实施对话 CUA 工具结果；没有 CDP/DOM 自动化或逐控件矩阵。 |
| 本机实物证据 | `b-desktop-evidence.json` 核对实际 profile：51字节密文、0600、共享JSON仅 `localSecret:TEAM_TOKEN`，演示值不在任何本卡公开JSON中；页面无个人值/原生路径。使用人工生成的无效演示令牌，无真实密钥。 |

类型检查发现 Diff 组件实际入参是 text，已修正消费；新增文件仅使用临时 npm prettier 整理可读性，没有增加项目依赖/锁或格式化无关源码。原生文件选择器按当前 AX 路径框定位，不读取用户正式目录；操作仅本卡隔离文件与 profile。

### 下一停点与未验证边界

B 已完成本机准备和正式页面核心路径；等待统筹审查派发 C，整卡保持进行中。真正 Skill MCP 正文读取、受控 MCP 工具调用、原生 BoundSession 重配、历史/用户 prompt 一次衔接和下架下一轮移除尚未实施/验证。当前模板目标未启动，也未发出实际 MCP 请求；不能将本机准备解释为连接成功。stdio/多Agent/双平台、目标TDSQL/完整中间件及组合回归仍归 HC-204。

没有自动提交/推送/归档/升版，也未切分支、worktree、stash/reset/clean。用户正式 A/B 桌面、线上服务及用户数据库未操作；A 的原回执与服务权限证据继续沿用。


### B 收口复核

最终类型/构建通过，5/5定向检查、边界自检与 diff/docs/tasks 检查通过。最终构建重启同一个隔离 profile 并重新演示登录后，目录及详情仍显示“本机已准备，尚未交给 Agent”和 TEAM_TOKEN 已配置，证明实际 macOS safeStorage 密文跨进程读回；已修正的 Diff 视图可正常打开。最终桌面日志未见 ERROR/Uncaught/TypeError；启动环境的系统 DNS 警告不作为 MCP 已连接证据。真实工具结果在本对话，机器摘要补入 b-desktop-evidence.json。

自查 main/preload/shared 只增加具名团队资产装配，client只补现有同源候选校验出口；无平行身份/通知/上传/协议、全局样式重画或 Agent 专用 Skill 字段。资产setup合并/能力和正式发送仍明确归 C。原生 CUA 只走核心路径及最终密文读回，没有展开全控件/组合验证。按约定向统筹回调后停止，Task保持进行中。

本轮临时桌面已通过正常退出关闭，临时 Java/MySQL 已退出；`jdbc.properties` 和 MySQL pid 文件已不存在。仅保留本卡隔离数据、profile 与无效演示凭据/证据供后续 C 复用。


## 停点 C 交付记录（2026-12-02）

B 经统筹复核后明确派发 C，沿 runtime → main/context → 既有状态区串行写入；没有增加线上ACP方法、Provider专用Skill字段、第二发送器、MCP代理或全局配置写入。

### 正式行为与模块边界

- `LocalAcpSession.reconfigureSession` 是本地宿主方法，复用 `prepareSessionSetup/sessionSetupPayload` 校验与能力过滤后比较实际 payload，相同配置无操作。只更换当前 BoundSession 的原生会话/自身lease，保留句柄、宿主映射、监听者、桌面binding/队列和其他共享会话；不调用不可复用的 close。配置变化清原生ID并标准newSession，发本地 reset reason `session-configuration-changed`，原历史只衔接一次。有效模型/模式恢复，不支持原选择则明确要求重选并阻止prompt；失败不会沿旧MCP发送。未确认旧原生连接关闭时保留实际诊断，不声称撤销外部授权。`getSessionSetup`仅供可信main获取配置内存副本，含鉴权，不进入IPC/状态/日志。
- 本机 TeamAssetsService 每轮固定快照/现态，仓库适用性由当前已授权 cwd 的真实 Git origin/upstream 与团队活跃仓库匹配；不采用订阅项自报的仓库范围，非Git只适用全团队。没有启用项不增加resolve/仓库云请求；最后一项关闭仍由context保留的上轮配置清除旧MCP。模板只转换标准 McpServer，保留宿主原配置；同名或合并超过32项拒绝受影响团队项，HTTP能力不足给实际原因。秘密只main短期解密使用，不写持久指纹/日志/renderer。
- 同一个 `sendBound` 覆盖手动和队列：激活/必要重配 → reset送达基线 → 本轮记忆/规约/技能目录装配 → 原sendPrompt一次 → 受理后推进快照。失败返回未发送，队列保留；steer继续当前活动轮快照。纯Skill变化只更新技能目录，不重建原生会话、不轮换context token、不重送未变化记忆/规约。
- 正式 `workbench-context` token 增 `list_team_skills/read_team_skill`，起草token仍只有原知识用途。列表按真实游标返回启用/适用固定版，正文只能读当前固定文件表；每次读前核对发布现态/规则/本机字节，下架或越界拒绝。首次/集合变化附16KiB内目录及读取说明，超预算整组提示。MCP response finish且token/活动轮仍匹配才标正文交付，避免迟到响应把下一轮标已读；reset同时清旧pendingDelivery。
- 既有会话状态区显示资产目录/正文/配置交付与不可用原因；实际MCP工具调用沿原工具卡显示。通用ACP没有可靠的所有Agent服务归属回执，故MCP资产状态保持保守“配置已交给Agent，连接待确认”，没有仅根据参数受理或工具名称猜测“已连接”。受控正常路径中的成功调用有独立HTTP端点证据。资产中心改为“下一轮生效”说明；中央会话与右侧布局未重画。

### 必要检查与真实路径

| 检查 | 结果/证据 |
| --- | --- |
| 运行时 | `npm --workspace @workbench/acp-runtime run build`；根TS loader执行 `session-reconfigure.test.ts` + `session-compat.test.ts`，8/8。一个真实stdio共享进程验证相同最终配置不动、目标重建/另一会话继续、原监听/模型模式保留、竞争发送拒绝、不能恢复需重选、坏配置不沿旧MCP发送；trace统计history/prompt各一次。`/private/tmp/hc245-tools/c-runtime-test.log`。 |
| 上下文/共同发送 | 根TS loader执行 `desktop/tests/team-assets-context.test.ts` + `workbench-context-delta.test.ts`，7/7。真实回环MCP读取正文/资源、下架/越界拒绝、起草工具隔离；纯Skill换版不动token/原生ID、不重复记忆；非Git不接自报仓库；原宿主保留、同名/32上限与HTTP不足；手动/队列都激活→装配→prompt，激活失败不发送/队列保留；reset/压缩基线复核。`c-context-and-send.log`。该组身份/服务与runtime参数使用夹具，与下行真实环境证据分开。 |
| 类型/构建/边界 | `npm run typecheck`、`npm run build`、`npm run check:boundaries -- --self-check` 通过，覆盖受影响四workspace，日志 `c-all-type.log`、`c-all-build.log`、`c-boundaries.log`。线上契约与A/B未改服务规则结果直接沿用，不重新迁移或跑全库。 |
| 隔离正式桌面 | 复用A38表数据和B独立profile；服务证据根 `/private/tmp/hc245-c-live.7Kka4e`、origin `http://127.0.0.1:54952`、profile `/private/tmp/hc245-b-desktop.aSSTzt`。使用普通自定义ACP命令 `/usr/local/bin/node scripts/workbench/fixtures/team-assets-agent.mjs`；没有真模型/Key。受控MCP仅loopback48005的无副作用ping，用无效演示令牌。 |
| CUA正常路径 | 管理资产页主动启用“实际技能读取验证”v1 → 团队本人会话原生选择隔离cwd → `HC245_READ` → 真实SKILL.md 166字节及资源39字节/摘要 → 受控MCP实际ping。发布Skill v2后页面主动“使用v2” → `HC245_SKILL_NEXT` → 同一原生ID、同一token，v2正文/资源实读，记忆块0。服务下架MCP → `HC245_REMOVE_NEXT` → 新原生会话只收到workbench-context，记忆基线恢复，MCP未再调用，第三条消息正常完成。 |
| 实际进程与调用证据 | `c-consumption-evidence.json`/`consumption-result.log`、`agent.ndjson`、`mcp.ndjson`。用户3条独立prompt，无自动重发；HTTP真实ping恰2次；两版SKILL.md/资源均记录实际字节/摘要。纯Skill轮的token比较在同一ACP进程内有效；第三轮跨进程token连续性由context单测/代码约束证明，未拿每进程首次比较布尔值充当跨进程证据。实际桌面历史计数夹具最初没匹配“定稿历史引用”标题，未据其0值宣称无历史；history仅一次由定向运行时trace证明。 |
| 界面与材料范围 | 原生AX/截图在本实施对话，真实工具卡“读取团队技能 SKILL.md / references/guide.txt 已完成”、下架与新会话衔接提示可见。无CDP/DOM；CUA一度回报窗口定位失效，重新选定/重置句柄后恢复，发送前核对输入，只有三条实际prompt。没有为补证扩全控件点击。 |

隔离数据准备脚本 `scripts/workbench/smoke-team-assets-consumption.mjs` 只通过既有API准备合成Skill/Project/本人会话、单变量换版/下架和只读证据断言，不操作桌面或偷偷发送消息；真实发送仅CUA。首次准备脚本误读ProjectResponse包装，已按现有扁平DTO修正并复用已建资产/Project。原4工具数量断言迁移为原4项+2只读Skill工具；首次回环检查受sandbox端口限制，获准后实际启动通过，不用失败输出冒充成功。新增只读close检查防止未listen的服务关闭错误盖住原失败。

### 真实边界与交付状态

- 本期证明真实Java/MySQL、正式Electron/preload/IPC、实际ACP子进程和HTTP MCP字节/调用；Agent行为由受控夹具决定，没有验证真实模型自主发现技能、理解遵从或具体商用Agent体验。MCP状态仍保守，实际成功以工具卡/端点证据为准。
- stdio为模板/入口/身份/权限与runtime参数定向验证，没有运行真实团队stdio程序；Windows、目标TDSQL/完整中间件、真实模型/多Agent、HTTP/stdio组合、角色竞争/多实例完整回归留HC-204。已有A/B证据沿用。
- 使用前已只读确认本测试origin对应的记忆目录不存在；真实路径只在该隔离origin/账号/Workspace下生成两份本机MD，不读取或覆盖其他origin/团队的现有team.md/personal.md，不改个人Skill/MCP和用户全局Agent配置。正常退出/换账号撤销token和临时秘密，退团仅清本卡缓存/密文；已交付内容不承诺收回。
- 按统筹最后派发，本轮完成后**先保持进行中**供最终复核，由统筹标待验收；不自动提交/推送/归档/升版，不切分支/worktree/stash/reset/clean。阶段回调一次后停止。

### C 收口复核

最终四workspace类型检查与构建、边界自检通过；`npm run tasks:sync`、`npm run docs:check`、`npm run tasks:check` 与 `git diff --check` 均退出0（`c-tasks-sync.log/c-docs-check.log/c-tasks-check.log`）。最后仅整理新增语句换行和注释，无行为变化，沿用已通过的定向证据，不追加全库测试。临时Electron通过正常退出关闭，本卡Java/MySQL/MCP进程均已退出；JDBC临时文件和MySQL pid已不存在，保留隔离数据/profile/字节证据供统筹复核。没有操作用户正式A/B、线上或现用库。用户说明、团队资产架构/总览/用户旅程和部署说明已同步当前真实消费边界。

自查聚焦 runtime重配/共享进程释放、原选择与失败阻止、main资产身份/秘密边界、共同发送顺序、Skill固定版/响应finish及通知/公开接口范围；未发现需扩大任务的接点。既有A/B服务、角色、回执、附件/交付、搜索证据沿用；未将配置参数接受写成连接成功。Task/看板仍为进行中，Todo按实际完成勾选，完整未验矩阵仍归HC-204。

## 统筹最终复核（2026-12-02，待验收）

统筹沿用已复核的 A/B 证据，抽查 C 的当前 BoundSession 配置比较与局部释放、模型/模式保留与失败阻止、共同 sendBound 手动/队列激活顺序、当前 cwd 的真实仓库匹配、正式 token 的固定 Skill 读取与响应送达、reset 后上下文基线及状态投影。未发现本期交付阻断，按当前授权将 Task 和看板更新为待验收，不执行归档。

独立核对 `/private/tmp/hc245-c-live.7Kka4e/c-consumption-evidence.json` 与两份实际进程日志：ACP 中 3 次用户 prompt、2 次新建、6 次 Skill/资源读取记录及 2 次 MCP 成功记录，HTTP 端点恰有 2 次实际 ping；纯 Skill 换版保持原生会话和 token，移除 MCP 后下一轮不再调用该服务。运行时 8/8、上下文/共同发送 7/7 的已完成日志与必要类型/构建/边界结果复用，统筹未再次启动服务或桌面，也未重跑无影响检查。

这些是隔离真实 Java/MySQL、正式 Electron 和受控 ACP 子进程的实现与主路径证据，不能替代真实模型自主发现/理解技能、真实团队 stdio 程序、Windows 或目标 TDSQL 的验证。原生 CUA 结果由实施对话提供，统筹本轮做源码与证据复核；完整验收仍按 HC-204。临时进程已由实施对话退出，数据和证据保留；没有操作正式 A/B、线上或用户现库，没有自动提交、推送、归档或升版。

## 既有服务器部署（2026-12-03）

用户明确授权部署到当前桌面使用的 `http://101.34.239.51:18084`。核对发现远端仍为30表版本，团队资产路由404；按实际差异迁移，而不是直接套用33表演练脚本。

- **构建与测试修复**：正常 `npm run server:build` 首次发现 `FoundationTest` 仍使用33表/旧回执名，99项中两项失败。实施对话仅修正该测试夹具，补旧回执残留和缺失扫描报告列的定向断言，生产校验未改。重新完整构建101项测试全部通过。构建日志 `tmp/hc245-deploy-20261203/build-final.log`。
- **备份与保数据升级**：停止原Java写入后备份程序、配置、SQL、systemd单元及数据库。显式重命名回执表，按唯一schema新增三张附件/交付表和五张资产表，给任务流转补 `submission_id` 默认空列。升级前后按原列、原主键顺序逐表核对摘要，原30表1007条记录一致；实际结构38表，旧回执名不存在。备份 `/opt/collaboration-server/backups/hc245-20261203T023505Z`，数据库压缩备份权限0600、目录0700。
- **服务切换**：部署与当前契约/规则一致的Java制品，保留原cluster模式与现有数据库、Redis/Kafka/ES连接配置，仅显式增加持久附件路径 `/opt/collaboration-server/data/attachments`。systemd正常运行，`/health` 返回UP，既有 `server:deploy --check` 通过。Java SHA-256：`491385f954279a7c0d5ce61ea4411f724c4f6e027df4cc4ad0e6b5db153e03bd`。
- **真实接口冒烟**：独立Cookie会话登录沈北辰、张景新，原团队资产目录、本人提议、管理员待审核接口均返回200。在既有「HC240隔离验收」团队提交合成Skill，确认本人列表和另一账号的管理员待审列表可见后由作者撤回；测试提议 `77ff962c-5493-4ae2-b882-22cff7e2514f`，未发布资产、未触发Agent。记录 `tmp/hc245-deploy-20261203/service-smoke.json` 和 `deployment-result.json`，不保存Cookie或登录密码。

这次补齐服务器部署与提交/查询验证，不替代桌面真实模型使用技能/MCP或其他任务卡的完整验收。用户可在两个桌面重新登录后继续资产中心测试；卡片保持待验收。

## 维护修复：目录刷新与会话提示（2026-12-03）

统筹转达用户“发现的问题，进行修复”，授权沿原卡修两处前端问题：服务确认提交后目录未及时展示/需手刷，切视图出现旧列表；正常Skill/MCP交付消息常驻会话黄条。整卡保留待验收，不重开编号或重复设计审批。

实际接点：TeamAssetsPage 的 mine/review 共用 proposals、列表/游标未绑定账号/团队/视图/筛选，200ms定时读取前 loading=false，刷新只有递增计数；effect依赖与load闭包分散，成功回执和目录刷新没有统一的读取边界。详情及操作回包还只按alive/被动effect代次检查。local-session-page 则将所有 teamAssets.message 无条件与 setupDiagnostics 拼在黄条里，成功状态因此也提示。

方案与执行顺序见本次追加Spec/Plan/Todo；仅 renderer 与自己的定向测试、同名过程文档和必要用户说明。主进程/shared/runtime/服务不改，不轮询/新增SSE或接口，不用延时重试。已有两账号真实Harness/workbuddy/deepseek-v4.1-flash调用mcp_smoke_probe的两次成功证据直接沿用：`/Users/beichen/Documents/Codex/2026-11-09/new-chat/hc245-mcp-verification-20261203.json`、`/private/tmp/hc245-cua-mcp-y3sivmjj/evidence.json`及requests.ndjson；本轮不重跑、不操作桌面或服务器。真实CUA修复后正常路径由统筹负责，完整矩阵仍归HC-204。

统筹中途复核补充两点同范围边界：目录先返回但localStatus未返回/失败不能显示未启用，已用null表示未知并暂不开放本机操作；AssetEditor原已在两次await后检查alive，仍需覆盖取消动作到卸载effect之间的间隙，父页编辑选择立即失效，子页/父页回执均复核当前编辑选择，不声称原有卸载检查缺失。

### 维护实现与必要证据

| 文件/接点 | 修复结果 |
| --- | --- |
| `desktop/src/renderer/features/team-assets/asset-directory.ts`（新增） | 原页面目录逻辑收敛到同一读取状态；账号/Workspace/视图/筛选/刷新键与最新请求序号共同约束，首屏重置游标、分页仅追加当前查询。旧成功/失败/本机状态回包不能覆盖新请求。没有轮询、定时重试或新API。 |
| `team-assets-page.tsx` | `useSyncExternalStore`直接消费上述状态，查询变化首帧显示当前加载态，移除200ms定时器；保存/审核/撤回/下架和本机操作成功即时失效并由同一effect重读。新提议定位“我的提议”，所选详情按选择/刷新目标重新读取；分页cursor不是effect依赖，不会反复重读首屏。账号/团队key销毁旧页面。 |
| `team-assets-page.tsx`、`asset-editor.tsx` | 本机状态未确认用null，成功空数组才代表无选择；未确认时标明未知并暂不开放本机操作。原编辑器两处await后的alive检查保留，父页取消/切标签时同步更换编辑选择，子页及父页回执再复核isCurrent，迟到回执不能盖掉新页面。详情/固定版/记录分页回包也复核当前选择目标。 |
| `local-execution-view.ts`、`local-session-page.tsx` | 黄条只纳入明确unavailable资产及原setupDiagnostics；正常目录/正文/配置交付不再常驻黄条。恢复提示、审批、工具卡及工具详情未改。main/shared保守状态不变，不伪造连接或按工具名推断归属。 |
| 同名Spec/Plan/Todo、用户说明 | 按Task→Spec→Plan→Todo追加维护范围，保留A/B/C和部署历史；说明自动校准、原工具步骤及仅异常提示。没有新全局边界或样式改造。 |

已执行且退出0：

- `node --no-warnings --experimental-loader ./scripts/typescript_loader.mjs --test desktop/tests/team-assets-directory.test.ts`：5/5，0失败/跳过。真实异步状态夹具覆盖成功写入后的重读与审核/下架状态更新；切视图与旧分页失败乱序；账号/团队/筛选与当前读取失败/角色边界；正常资产消息不进黄条且异常/原诊断保留；本机状态延后/失败与成功空数组的区别。日志 `/private/tmp/hc245-tools/renderer-fix-tests-20261203.log`。不将纯状态测试冒充原生窗口验证。
- `npm --workspace @workbench/desktop run typecheck`：通过，`renderer-fix-type-20261203.log`。
- `npm --workspace @workbench/desktop run build`：main/preload/renderer构建通过，最终renderer 7.60s；`renderer-fix-build-20261203.log`。构建后不再改生产源码。
- `npm run check:boundaries -- --self-check`：4workspace与负例通过，`renderer-fix-boundaries-20261203.log`。

本轮源码审查确认父页tab/取消确实可在子编辑器busy期间触发，因此只补编辑选择的同步失效，不以禁用整页导航或延时回调处理。未增加编辑器原生取消/窗口矩阵；最终源码和一条原生CUA路径由统筹负责。Java101与两账号真实Harness/模型调用两次MCP证据直接沿用；不重跑角色/迁移/服务器/Agent流程。

本轮未改shared/main/runtime/client/contracts/server，未新增ACP、后端/SSE字段或连接认证，没有操作正式A/B和服务器，没有提交/推送/切分支/worktree/stash/reset/clean。保持待验收，完成回调后停止。

维护收口：`npm run docs:check`、`npm run tasks:check`、`git diff --check` 均退出0，日志为 `/private/tmp/hc245-tools/renderer-fix-docs-20261203.log`、`renderer-fix-tasks-20261203.log`；Task与看板状态未改，仍待验收。最终改动仅5个renderer源码（含新增目录模型）、1个新增定向测试、同名四文档与必要用户说明；完成回调后冻结，等待统筹复核，不宣称原生CUA已通过。


### 统筹维护复核与真实点击（2026-12-03）

统筹复核目录读取的查询归属、请求序号、本机未知状态和编辑选择失效，以及会话异常提示的窄投影；直接沿用本轮5/5定向检查、desktop类型/最终构建、边界和文档结果，没有重跑未受影响的后端与真实MCP链路。

通过原生CUA重启并加载本轮正式构建，在既有服务器的张景新窗口、平台架构二组协作区，登记无凭据测试提议 `mcp-ui-refresh-20261203`（“界面刷新回归验证 20261203”）。仅点击一次提交，自动转到“我的提议”，新行及所选待审核详情自动出现；随后在“已发布/我的提议”之间切换，两个目录显示各自数据。全程未点“刷新资产”。提交时间界面为14:50:33；仅撤回这条测试提议后，详情及列表自动更新为“已撤回”、第2次修订，界面时间14:51:09。没有发布、订阅、连接或执行该测试MCP，保留撤回审核记录。

重开原MCP测试会话，原有成功回复及调用标识仍可读取。正常资产消息不再进入黄条的行为由源码和定向投影测试确认；本轮未新发Agent消息，未将重启后无活动状态的历史页面当作新一轮实际交付证明。原两账号真实模型/MCP成功证据沿用，未重新启动临时端点。原生AX/截图在统筹对话，结构化记录 `/Users/beichen/Documents/Codex/2026-11-09/new-chat/hc245-ui-maintenance-20261203.json`。

本次维护未发现阻断，保留HC-245“待验收”；未提交、推送、部署或归档。完整多平台、角色/取消竞态组合仍归HC-204。
