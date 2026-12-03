# HC-245 团队技能与MCP配置分发

[Task](../task/HC-245-团队技能与MCP配置分发.md) · [Spec](../spec/HC-245-团队技能与MCP配置分发.md) · [Plan](../plan/HC-245-团队技能与MCP配置分发.md)

> 2026-12-02 A/B/C 本期实现及必要隔离验证已由 lody 统筹复核通过，Task 标为待验收。已勾项对应实际实现或必要证据，完整平台与目标环境矩阵仍归 HC-204，不在本卡假定通过。

## 停点 0：Spec 修订与 Plan/Todo 审查交付

- [x] 核对 git status，保留统筹认领、看板、调度与既有文档；沿 harness_lody 共享工作区，不派生代理或切换工作区。
- [x] 记录 Spec 审查通过及三组公共授权；保留当前只交文档、不进入生产实施的阶段门槛。
- [x] 修订 Spec：Skill/目录快照与实际 MCP setup 分开；相同最终 setup 不重建，纯 Skill 变化不轮换 context token。
- [x] 修订 Spec：只重配当前 BoundSession，不调用 close()、不影响共享会话，保留监听器、队列、model/mode 选择及一次 reset/history。
- [x] 修订 Spec：激活/重配先于本轮上下文装配，重置送达基线，用户 prompt 只一次；无订阅且无遗留 MCP 不新增 resolve/重配。
- [x] 修订 Spec：原回执 action/指纹/响应/权限先后/事务保持，明确 RENAME TABLE 与停旧写入、人工改名、部署、只读核验顺序。
- [x] 修订 Spec：所有 Workspace/用户通知读取、SSE、Inbox 和游标来源复核私人审核权限，只限定资产事件。
- [x] 修订 Spec：当前 UI 明确 MCP 读取技能、预装 stdio 入口和本机 JSON 凭据导入步骤，不扩大扫描/布局范围。
- [x] 建立同名 Plan，再建立本 Todo；按 A 服务、B 资产中心/本机、C 正式发送/实际消费拆分，列清第一停点。
- [x] 更新 Task/看板，通过 diff、docs:check、tasks:check 和 35 个本地链接检查，明确本轮没有生产/真实服务验证。
- [x] 向 lody 回调 Spec 修订位置、Plan/Todo 路径与准备进入的 A 停点，随后停止，等待实施派发，不轮询。

历史查看方式：停点0仅交四文档并获统筹批准；当前已完成 A/B/C，Task 进行中供最终统筹复核。

## 停点 A：团队提议、扫描、审核与固定版本服务

- [x] 取得统筹对 Plan/Todo 和 A 的实施派发，核对 git status 与公共文件现状，无关改动保留。
- [x] 在唯一 Schema/OpenAPI/fixtures 落资产、固定版本、提议/审核、resolve、分页及受限扫描错误，保持当前 Cookie/CSRF/Bee 包络。
- [x] 落单一版本化规则与少量同源正反例；TS/Java 扫描覆盖元数据/全部文件，摘要/原文一致，高危阻断、review 项审核确认，不执行任何候选代码/外部 URL。
- [x] 抽最小 ProposalTransitions 和 WorkspaceOperationRequests，迁移 HC-241 调用；原 action/指纹算法和值/回执内容/权限校验先后及事务不变，删除旧 once，不留 wrapper/双表。
- [x] 修改唯一 schema.sql：保数据回执表名与五张资产表；Foundation 只读检查同步，实际核对表数，不启动自动 DDL。
- [x] 实现有界资产服务/DTO/Store/Controller/RouteCatalog：私人草稿/待审、退回重提、固定发布、基线与作者成员版本、下架和 resolve。
- [x] 发布/回执/轻量通知共用团队锁下的写事务；相同请求重放、不同输入冲突，回执读取前复核权限，不将扫描密钥片段持久化。
- [x] 同一通知 outbox 支持作者/管理员受众，Workspace after/SSE、用户 afterForUser/afterInWorkspace/SSE、latestCursor 及其他实际游标来源均套当前资产审核权限；既有公开事件不改。
- [x] 接入现有 Inbox 来源/计数/现态检查，只有当前管理员可处理 submitted；不另建通知流或默认外发资产内容。
- [x] client/state/types/export/规则资源构建与已有通知失效链接入正式具名接口，不让 renderer 持登录凭据。
- [x] 编写保数据部署说明：停旧写入/备份核对 → 显式 RENAME TABLE/建五表 → 部署匹配新服务 → 只读结构及原回执核验 → 恢复写入；不混跑、不重建现库。
- [x] 用隔离旧回执样本验证改名后原 action/指纹/response 保留并可重放；不读取或修改用户/线上数据库。
- [x] 通过受影响 client/server 构建/类型、Node/Java 契约与边界；少量规则与私有权限检查通过。
- [x] 隔离 Java/MySQL 演示提交→管理员批准→成员可见/resolve；高危报告给具体位置，其他开发者/降级管理员在各读取/Inbox 看不到待审事件。
- [x] 将 A 最终收口结果写回 Task/Todo，按派发边界回调后停止；不声称已做桌面或 Agent 加载。

查看方式：隔离服务的 API/脚本报告展示 pending、published v1、resolve ready 和扫描 ruleId；原知识请求返回相同回执，未审核条目对无权者不可见。正式桌面入口由 B 接入。

## 停点 B：资产中心与本人本机订阅/配置

- [x] A 接点稳定且取得 B 派发，重新核对共享文件；只使用隔离服务数据和独立 Electron profile。
- [x] 主进程实现 native 文件夹选择及受限包快照，拒绝越界/链接/特殊文件/超限；页面只持 selectionId，经同身份 client 上传。
- [x] 实现 origin/账号/Workspace/固定版隔离缓存和订阅，二次扫描/摘要核对后原子 ready；迟到回包/身份变化不登记半成品。
- [x] 本机仅接受受控 HTTP/预装 stdio 模板，检查订阅数量、凭据槽与程序身份；本卡不改个人宿主配置。实际合并/HTTP能力/同名及总数检查随 C 正式 setup 实施，不以 B 准备状态代替。
- [x] stdio 只选已安装的绝对入口并确认固定参数，不下载/安装或运行 shell/解释器启动链，不写全局 MCP/Skill 配置。
- [x] native 导入本机 JSON 凭据，main 校验槽/大小后 safeStorage 加密；按资产版本隔离；renderer/云端只见槽和状态，安全存储不可用不明文降级。
- [x] shared/preload/IPC 和 collaboration-ipc 正式具名装配，复用来源/身份/句柄检查；不暴露通用文件/URL/shell 或秘密输入端口。
- [x] 清注销/换号/销毁时的选择句柄与解密值；明确退团才清本卡团队目录，切侧栏不改旧会话绑定或删另一有效团队配置。
- [x] 管理页新增团队资产中心，复用组件/字体/主题及线框，完成目录/我的提议/审核详情、差异/扫描和成员主动启停/更新入口。
- [x] 页面清楚说明 Skill 正文读取、预装 stdio 和凭据 JSON 导入；区分本机准备与 Agent 交付，B 未接 C 时不得显示已加载/已连接。
- [x] Inbox 定位同一资产详情，不再写一套审核；中央对话/工具/输入和右侧文件/Git 操作保持当前设计。
- [x] 通过受影响 desktop/client 类型/构建/边界与少量物化/秘密返回形状检查；CUA 仅走一次正常入口及核心操作，记录实际 host/服务边界。
- [x] 记录 B 证据和真实状态，按派发边界回调后停止；不重复 A 的完整验证、不提前声称正式发送链已通过。

查看方式：在隔离桌面「管理与设置 → 团队资产中心」能提议、审核、订阅和配置；页面显示本机准备与缺失槽状态；缓存/密文只有主进程可用，Agent 交付尚未完成时如实显示。

## 停点 C：正式发送、真实消费与下一轮生效

- [x] B 接点稳定且取得 C 派发，先 runtime，再 main/context，最后现有 UI 状态装配；不另建发送器。
- [x] 实现通用本地 reconfigureSession/reset reason，复用同一校验/能力过滤，比较最终实际 setup；相同配置无操作，秘密不进入日志/renderer/持久指纹。
- [x] 重配仅当前空闲 BoundSession，竞争发送不受理；不调用 close()、不清监听器/宿主映射，不 stop 共享进程/其他会话，桌面 bindingId/队列/消息保留。
- [x] 沿原 lease/native ID store/newSession/reset/history 实现一次衔接，保留有效 model/mode；不可恢复时在原配置入口明确要求重选，不默认发送。
- [x] 用少量定向 ACP 检查证明相同 setup 不动、目标会话真实变化、共享其他会话继续、旧句柄订阅仍有效、选择保留或明确拒绝，以及失败不调用旧 MCP。
- [x] 本机资产快照与实际 MCP setup 分离；稳定非秘密指纹只用于准备判断，不代替实际比较。纯 Skill 变更/resolve 提示不重建、不轮换现有 context token。
- [x] 在 sendBound 共同入口覆盖手动/队列：激活/必要重配 → reset 基线 → 本轮上下文装配 → 原 sendPrompt 一次 → 实际送达确认；steer 沿当前轮快照。
- [x] 没订阅且无遗留 MCP 的会话不新增云端 resolve/重配；最后一个 MCP 停用仍移除旧实际配置，不能被零订阅快路径跳过。
- [x] reset 后记忆/规约/Skill 基线不被旧 pendingDelivery 吞掉；仅 Skill 变化只更新技能目录；用户文本只一次，历史只衔接一次。
- [x] 正式 context token 增 list_team_skills/read_team_skill，限定合法订阅固定版/文件表；起草 token 不增权限，HTTP 不支持提示真实不可用。
- [x] Skill/资源 MCP 响应实际完成才标正文交付；MCP状态保守显示配置交付/连接待确认，真实成功由工具卡及端点证据确认，不以下载/参数受理代替读取/连接。
- [x] 运行中不热替换，下架下一轮停止目录/MCP；失联/规则不能确认则暂停团队项；失败不得原配置继续或自动重复用户 prompt。
- [x] 身份与绑定失效复用原 token 撤销，退团只清本卡缓存/密文，晚到操作不写盘；个人 Skill/MCP 和 team.md/personal.md 路径/内容不覆盖。
- [x] 通过新增 runtime 和受影响消费者的类型/构建/契约/边界，直接沿用未影响的 A/B 证据，不跑全库回归。
- [x] 一条隔离正常路径：提交→批准→有效成员主动启用（A已验证另一成员目录/resolve；C用隔离本人会话验证实际消费）→真实 ACP 读 SKILL.md/一个资源→实际调用受控 HTTP MCP→改变/移除配置后继续对话。
- [x] 同一路径记录仅 Skill 改动时原生 ID/context token 不变、实际 MCP 变化时新会话/一次历史、用户文本不重复；不扩大成多平台/全控件矩阵。
- [x] 更新用户说明、资产架构/架构总览/用户旅程、保数据部署步骤和 Task/Todo/看板，区分真实服务/进程、受控模型/MCP与未验证项。
- [x] 自查授权范围、唯一 canonical 路径和必要证据，按最后派发先保持进行中，回调 lody 供最终复核后停止，由统筹标待验收；不提交、推送、归档或升版。

查看方式：隔离桌面正常发起会话，既有工具卡显示真实固定 Skill 正文及受控 MCP 调用；仅改 Skill 后继续同一原生会话；MCP 变化后状态区说明新建与历史衔接，下一轮对话继续且旧 MCP 不再透传。

## 验证与交付边界

- [x] Task 记录实际运行命令、环境/隔离根、必要输出和失败修复；未跑的检查明确列未验证，不以计划中的命令冒充通过。
- [x] 正常 UI 操作只用 CUA，避免旧 CDP 自动化；不操控或重启正式 A/B，不访问线上/用户数据库和真实密钥/个人配置。
- [x] 目标 TDSQL/完整中间件、Windows/macOS、多 Agent、HTTP/stdio 组合及撤权竞态全矩阵交 HC-204，本卡没有扩张扫描为通用检测或沙箱。

当前文档与停点 A/B/C 已完成，真实证据及未验边界见 Task；等待统筹最终复核，不自行归档。
