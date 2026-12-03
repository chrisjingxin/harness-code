# HC-245 团队技能与MCP配置分发

> 2026-12-03 目录刷新与会话提示维护已完成前端实现、5项定向检查及desktop类型/构建/边界，等待统筹源码与原生CUA复核；整卡保持待验收。维护范围见文末追加节。

[Task](../task/HC-245-团队技能与MCP配置分发.md) · [Spec](../spec/HC-245-团队技能与MCP配置分发.md) · [Todo](../todo/HC-245-团队技能与MCP配置分发.md)

> 2026-12-02 A/B/C 本期实现及必要隔离验证已由 lody 统筹复核通过，Task 标为待验收。以下保留实施顺序、工作包及原阶段派发记录；完整平台与目标环境验收归 HC-204。

## 1. 现状、目标与执行规则

现有桌面已有团队角色、知识审核、同身份协作客户端、回环 MCP 和 ACP 会话配置，但缺少团队 Skill/MCP 的完整发布与启用路径。改造沿这些现成接点建立资产审核和本机消费，不另建身份、协议、发送器、通知流或 Agent 专用安装分支。

调研基线为 `harness_lody@275c9a6ce5acfc9e89cb997d1754bada12267ad8`。共享工作区已有统筹认领、任务看板和调度记录，保留全部原改动；每次实际实施开始先核对 `git status --short` 与受影响文件。沿用本工作区，不切分支、建 worktree、stash/reset/clean、提交推送、归档或升版。不调用 Skill、不派生代理、不重新尝试已知不可用的 CodeGraph/OpenWiki。

统筹已授权 Spec 第 11 节的公共契约、唯一 DDL/回执收敛、通用本地 ACP 刷新、通知受众及 main/preload/shared、client/export、renderer/admin/Inbox 装配。按 **A 服务与契约 → B 本机与正式页面 → C 运行时与正式发送** 串行写公共接点；没有并行卡需要临时接口，不保留兼容 wrapper、双表或第二套规则/发送链。后续发现真实范围/契约冲突才回调。

每个工作包记录可观察结果后按统筹派发边界停下回调；不逐项问用户，不轮询统筹。如果后续统筹明确将 A～C 合为一次派发，则按本文内部顺序继续，到指定停点或真实阻塞再回调。停点 0 已交付并获批准；A 已通过统筹复核，B 已按后续明确派发实施；C 已按后续明确派发实施；最终由统筹标待验收。

## 2. 停点 0：文档链可以审查（已完成历史）

依统筹六项意见修订 Spec：资产快照与实际 MCP setup 分开；当前 BoundSession 内重配且保留用户选择/共享会话；重配先于本轮材料装配且一次 prompt/history；原回执保数据/部署步骤；所有通知读取和游标来源复核；清楚说明首版文件/stdio/凭据导入限制。

建立本 Plan 和同名 Todo，在 Task 记录已批准的 Spec、当前文档待审与准备进入的 A 停点；同步任务看板，运行 diff、文档、任务一致性检查，核对本地文档链接。完成后向 lody 回调一次并停止，不写生产代码。

**查看方式：** 打开本卡四份文档。Spec 第 7.2/7.3/8.2/8.3/9/10/11/12 节能看到收窄后的约束；Todo 只勾文档阶段，A/B/C 都未执行。工作区没有本轮新增生产改动。

## 3. 停点 A：团队提议、扫描、审核与固定版本服务

**前置：** 统筹审查 Plan/Todo 并派发 A；重新核对共享工作区。这个停点以隔离服务的可检查响应展示行为，正式桌面操作在 B 接入，不将 API 证据称为 UI 走查。

### A1. 锁定线上形状与单一规则

1. 在现有 collaboration Schema/OpenAPI 增加 Spec 第 4/7 节的资产、版本、提议/审核、resolve 和分页定义；平台 ErrorDetail 增受限 ScanReport，补同包包络映射，不另建协议版本。
2. 先落 `contracts/rules/team-assets.rules.json` 及少量正反例，列明 v1 的 block/review 规则、位置、大小/结构规则与合法占位。实现纯 TS 校验/扫描门面和 Java 强制扫描，共读同一资源；构建时复制资源，避免手维护第二份。规则只解释明确谓词，扫描不执行文件、URL、shell 或模型。
3. 文件表/候选/扫描结果对齐同一内容摘要，保留原文和换行；服务端重算并扫描元数据与全部文件。报告不包含秘密命中原文。block 不落待审/回执，review 必须管理员逐项确认。共享夹具覆盖一个合法包及结构/凭据/下载执行/隐藏外发的代表项即可，不做通用恶意程序检测。

### A2. 收敛现有审核回执并建立资产事实

1. 从 HC-241 抽最小 ProposalTransitions 和 WorkspaceOperationRequests，迁移原知识调用。保留旧 action 字符串、原 JSON 指纹算法与值、请求/响应、成员校验先后、锁和事务；删除原 once 实现，不改变知识内容/反馈/发布行为。
2. 修改唯一 `server/src/main/resources/db/schema.sql`：将回执表改名并保持数据形状，增加 item/version/version_repository/proposal/event 五表。对齐 Foundation 的只读核对；实际数以脚本统计为准，预期从 33 到 38，不在应用启动执行 DDL。
3. 实现 TeamAsset DTO/Store/业务服务与 Controller，在同一团队锁下校验角色、提议/目标基线、作者成员版本及扫描摘要；版本不可变，发布/回执/轻通知共事务。补 RouteCatalog 的具名路由、请求大小与查询白名单。
4. 提议仅作者/当前管理员可读；草稿不让管理员自动窥见，其他开发者查 ID 也是不可见。退回须理由，修改重新扫描；管理员发布生成固定版，下架阻断后续激活。resolve 只服务当前成员的有界所选版本，不向任何 MCP 目标发请求。

### A3. 复用通知与客户端

1. 扩展原 NotificationPort/Store 的受限作者/管理员受众；仅资产审核事件加现态权限谓词，既有公开项目、Task、知识事件的语义不变。
2. 同一权限约束覆盖 Workspace `after`/SSE、用户 `afterForUser`/`afterInWorkspace`/SSE、`latestCursorForUser` 等游标来源、Inbox 来源/计数及实际调用方，不能只在写接收人或详情时检查。接收人降级后旧私有审核事件从这些入口都不可读。
3. 资产审核接入现有 InboxItemSource/InboxActionabilityChecker，正文仍从资产详情读；新增事件只携带 ID/类型/时间，不默认增加外部 IM 内容或发送动作。
4. 在 collaboration-client 增独立 team-assets 类型/具名 client/state 方法、错误解析、资源构建同步及必要出口；用户/项目更新服务承接同一轻量事件的失效刷新。复用 Cookie/CSRF 和 applicationWorkspace，不让 renderer 直接持网络身份。

### A4. 先写可执行的保数据部署说明

在 `docs/developer/project/团队资产部署.md` 记录新隔离库准备与已有库的维护步骤。已有库必须先停旧写入并备份，比较旧回执行数、唯一键、action/指纹/response，再由运维显式执行：

```sql
RENAME TABLE wb_knowledge_request TO wb_workspace_operation_request;
```

之后按唯一 schema 的新定义显式建立五张资产表，部署配套新服务/规则，启动仅作结构检查；再次核对原行/约束/指纹/响应及一条旧知识请求的回执，再恢复写入。禁止新旧服务混跑不同表名；不自动 DDL、不把整份建库脚本对用户现库重放、不 drop/recreate。实施只在隔离数据库实际演示 rename 保数据；此说明不授权触碰线上/用户现库。

**可观察结果：** 隔离服务中，开发者提交 → 私有 pending → 管理员批准生成 v1 → 另一成员目录可见且 resolve ready；一个高危候选被拦并显示 ruleId/位置，另一个 pending 对其他开发者/降级管理员的各通知读取与 Inbox 不可见。旧知识请求在改名后以相同指纹重放原响应。

**必要验证：** Node/Java 契约、client 类型/构建、server build、边界与文档检查；少量同源规则夹具和一组隔离 Java/MySQL 发布/私有权限/回执检查。复用已有角色基础，不重跑 HC-240/241 全套。结果写 Task；A 后按派发边界回调，不提前声称“Agent 已加载”。

## 4. 停点 B：资产中心与本人本机订阅/配置

**前置：** A 的接口稳定且统筹派发 B。使用隔离服务数据和单独 Electron profile；不能连接正式 A/B 或线上验证。

1. 在 `desktop/src/main/team-assets/` 实现本机选择快照、扫描、下载/物化和订阅。native 选择文件夹时拒绝越界/链接/特殊文件并固定原字节；页面只持 selectionId，上传经既有客户端。缓存按 origin/账号/Workspace/资产/版本隔离，完整二次校验后原子 ready，所有异步返回复核身份代次。
2. 本机配置服务只接受受控 HTTP/预装 stdio 模板，转换成标准 McpServer 前检查声明字段和本机授权。stdio 原生选绝对程序路径、核对文件身份；不得下载/安装/执行 shell 链。模板名字不能覆盖原宿主 MCP。
3. 通过原生选择器读取用户本机 JSON 凭据文件，main 校验槽和大小，safeStorage 加密保存；renderer 只见槽名、缺失/已配置状态。按版本隔离，不自动复用令牌到新目标；安全存储不可用时拒绝明文落盘。普通页面无秘密输入框、任意路径/URL/shell 端口。
4. 建立受限 TeamAssetsHost/shared/preload/IPC，在 collaboration-ipc 具名装配，复用窗口来源守卫、当前成员/身份和选中句柄检查；注销/换号/窗口销毁清临时对象和解密值，退团只清本卡目录。
5. 在管理与设置的账号与团队分组增加资产中心，复用当前组件/字体/主题与 Spec 线框；提供已发布、我的提议、管理员待审、包/模板预览、基线差异、扫描说明、固定版订阅/更新/停用、本机配置。Inbox 只定位同一详情，不复制审核表单。
6. 区分“本机准备完成/已订阅”和“实际向 Agent 交付”。B 阶段尚未完成正式发送接线，页面不能展示“已加载/已连接”或虚构下轮成功；真实消费状态在 C 接入。同样不为分段创建临时接口/成功占位。

**可观察结果：** 隔离正式桌面能打开资产中心，沿同一页走提议/批准/目录/主动订阅与本机配置；目录与密文处于本卡隔离根，renderer/云端只出现槽名。显示“本机准备完成，尚未交给 Agent”的真实状态，不改变中央对话及右侧文件/Git。

**必要验证：** desktop/client 受影响 typecheck/build 与边界，少量本机包路径/物化/身份隔离和秘密返回形状检查；一次正常入口/核心操作走查（界面操作只用 CUA）。不逐控件点击、不运行旧 CDP UI 自动化。已验证 A 的服务语义直接复用；本阶段不声称 Agent 消费已通。

## 5. 停点 C：正式发送、实际消费与下一轮配置生效

**前置：** B 本机状态和端口稳定且统筹派发 C。串行先做 runtime，再主进程/上下文，再现有 UI 状态投影。

### C1. 当前 BoundSession 的有条件重配

1. 在 `@workbench/acp-runtime` 的公开 LocalAcpSession 增本地 reconfigureSession 和 reset reason；复用 HC-234 prepare/sessionSetupPayload 的校验/能力过滤，按最终有效 setup 比较。仅 Skill 变化或诊断变化不触发它，相同最终 setup 不动原生会话/监听器/凭据。
2. 重配入口以当前绑定的空闲/交互状态保护自己的状态，重配期间不受理竞争 prompt。不得调用不可复用的 close()，保留这个 BoundSession 和注册表/订阅者；只关闭当前原生会话并释放本绑定 lease，不能 stop 共享进程或其他会话。通过同一个 native ID store 清旧 ID，标准 newSession，沿既有 reset/history 路径衔接一次。
3. 保存已确认且受支持的 model/mode 选择，按新原生会话的能力恢复。无法恢复则显示明确状态、要求在现有配置入口重选，不能悄悄按默认值发 prompt。新建与配置失败不复用旧 MCP、不自动重复用户文本。
4. 用一个受控 ACP 进程的定向检查证明：相同 setup 无操作；真实 MCP 变化只重建目标会话；另一共享会话仍正常；旧句柄监听仍收事件；model/mode 保留或明确拒绝；用户 prompt 与历史衔接各一次。复用现有 fixture 风格，不改可选 Agent 内核。

### C2. 共同发送入口先激活、后装配

1. 资产服务分开维护本轮资产快照和最终实际 MCP setup。对有订阅版本做有界 resolve、当前规则/本机配置复核，生成可读 Skill 集与受控 MCP；用户只切侧栏不改真实会话 Workspace。未订阅且上轮无待移除 MCP 时走原路径，不增加云端 resolve 或重配。
2. 在现有 sendBound 的共同发送链（手动/队列）完成必要激活/重配之后，再组装本轮 contextBlocks；steer 沿当前轮快照。相同 workbench-context 绑定复用现有 token，不为 Skill 变化重新 prepareSession。稳定非秘密指纹仅作准备提示，最终生效配置仍须实际比较。
3. session-reset 先清旧已送达状态/待送达快照，再组装新基线；当前用户文本只经原 sendPrompt 一次，historyOnReset 只衔接一次。Skill 集合变化只更新技能目录送达状态，不重发未变化的记忆/规约。失败清楚反馈，不能走旧团队 MCP 或自动重试 prompt；需要移除失败项后继续时，必须先确认该配置真正生效。
4. 同一 workbench-context 正式 token 提供 list_team_skills/read_team_skill；按本轮合法固定版/文件表读正文和受限资源，起草 token 不增权限。MCP 响应实际完成才记正文交付，HTTP 不支持时显示能力不足；不写全局 Skill 配置，不把本机路径/脚本执行能力伪装成原生安装。
5. 轻量事件只失效元数据；技能/MCP 下架后下一轮移除目录/配置。运行轮不热改，不回收已交付内容；注销撤销 token，退团清本卡缓存/密文，迟到结果不得写盘。只通过已有会话状态区/工具卡展示“目录交付、正文交付、配置已交付、连接未确认/实际调用成功”。

### C3. 一条正常路径与收口

沿隔离真实 Java/MySQL、独立 Electron profile、实际 ACP 进程和无真实密钥的受控 MCP/模型端点，串起“提交 → 管理员批准 → 另一账号主动启用 → 实际读 Skill 与一个受限资源 → 实际调用受控 HTTP MCP → 改变/移除 MCP 后继续对话”。同一条路径中保留一条仅 Skill 改动的次轮证据，证明原生 ID/context token 不变；用户文本和历史不重复。必要时可将服务准备与 runtime 参数证据由有界脚本完成，界面只检查正常入口和核心操作，不强行全部变成逐屏点击。

记录真实服务/进程、模型/MCP 夹具、实际字节/调用与尚未验证边界；不把“配置已交给 Agent”写成“连接成功”。HTTP 主路径不能冒充 stdio/多 Agent/Windows 实测。运行过的 A/B 等价检查直接复用，只在代码新变化影响结果时补对应检查。

完成后更新用户说明、团队资产架构、保数据部署说明、架构总览/用户旅程、本卡 Task/Todo/看板；检视 diff 是否只有授权范围、是否删除了旧回执实现和临时路径。Task 只标待验收，完整矩阵交 HC-204；回调统筹一次并停止，不提交、推送或归档。

## 6. 必要命令与证据边界

下表是实施后按受影响范围执行的命令，不是本轮已运行结果。A 先检查服务/契约/client；B 增 desktop；C 增 runtime 和整合消费者。同一最终代码状态已通过的结果可以复用，不在每小步重复所有命令。

| 用途 | 命令 / 执行边界 |
| --- | --- |
| 文档阶段 | `git diff --check`、`npm run docs:check`、按需 `npm run tasks:sync` 后 `npm run tasks:check`。 |
| 线上契约 | `npm run contracts:smoke`、`npm run server:contracts`；扩展现有夹具，不要求数据库。 |
| 构建/类型 | A 用 `npm --workspace @workbench/collaboration-client run typecheck`/`run build`、`npm run server:build`；B/C 用受影响 workspace 的 typecheck/build，收口可用 `npm run typecheck`/`npm run build` 覆盖实际已变四包。不重复运行无新影响的构建。 |
| 运行时关键行为 | 用根目录现有 TS loader 跑 `packages/acp-runtime/tests/session-compat.test.ts` 及本卡新增定向文件，只覆盖 C1/C2 关键边界；不是全部 runtime/桌面单测。 |
| 新本机/服务边界 | 少量同源扫描、回执/私有通知权限、本机秘密隔离、发送顺序检查，加一个隔离 Java/MySQL 服务冒烟与一条正式消费路径；具体文件名随实现记录到 Task，不先创建无用测试入口。 |
| 工程边界/收口 | `npm run check:boundaries -- --self-check`、文档/任务检查；必要时 `npm run project:check` 汇总。不开旧全库测试。 |

所有样本、数据库、端口、profile 和模型/MCP 凭据均为隔离用途；真实个人 Skill/MCP、项目记忆路径和正式 A/B 不被读取、修改或重启。服务端部署/初始化只针对显式隔离库；网络、JDK、Electron 或加密存储缺失是实际环境边界，记录后回调，不能用 mock 声称真实过程已经通过。

HC-204 负责目标 TDSQL/完整中间件、双平台、HTTP/stdio/多 Agent 组合、角色撤销竞态全矩阵和整体回归。本卡不为填满清单扩张静态扫描或遍历全界面。

## 7. 维护停点：目录自动校准与异常提示（2026-12-03）

沿Task → Spec追加范围后建立本节及Todo，不重新申请阶段审批。

1. 收敛资产页为一个带查询归属和请求序号的目录状态：账号/团队/视图/筛选/刷新 → 当前读取 → 接受最新回包。分页只用同一查询的cursor，切换即显示加载；删除原200ms延后读取。详情和操作回包复核当前选择，身份变化销毁本页状态。
2. 服务确认写入后统一主动失效并重读目录/详情，保留新提议定位和审核后可读详情；失败显示真实错误，避免成功回执后继续展示旧列表或错误空态。
3. 既有local-execution-view新增窄的诊断投影，仅明确unavailable资产进入异常黄条；正常交付留原工具卡，保留setupDiagnostics/恢复/审批和当前main/shared诊断。
4. 用可控异步回包定向检查保存后刷新、视图/身份切换与旧分页/失败乱序、操作后详情更新；提示检查正常状态不额外报警、异常及原诊断保留。仅受影响desktop类型/构建、边界和文档检查，完整已过流程不重跑。

可观察停点：提交后“我的提议”自动出现并选中，切已发布/待审只展示当前结果；会话普通工具步骤没有额外资产黄条，真实不可用仍提示。完成一次回调统筹，等待其源码复核和原生CUA正常路径；保持待验收、不提交推送、不部署。

本机状态尚未返回或读取失败时保持“未知”，不把空数组占位解释为未启用；确认后才开放本机操作。编辑器取消/切标签时父页立即撤销当前编辑选择，迟到保存回执不切回“我的提议”或覆盖新选择；原有卸载alive检查继续保留。
