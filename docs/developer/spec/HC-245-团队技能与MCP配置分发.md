# HC-245 团队技能与MCP配置分发

> 2026-12-03 目录刷新与会话提示维护已完成前端实现、5项定向检查及desktop类型/构建/边界，等待统筹源码与原生CUA复核；整卡保持待验收。维护范围见文末追加节。

> **当前进度：** 2026-12-02 A/B/C 本期实现及必要隔离验证已由统筹复核通过，Task 标为待验收；真实模型自主效果与目标平台/环境完整矩阵仍归 HC-204。下列设计审查记录为阶段历史，当前实现与证据以 Task 为准。

> 2026-12-01 lody 统筹按收窄意见审查通过 Spec，并授权顺序建立同名 Plan、Todo。本版已补齐“仅 Skill 变化不重建原生会话”、当前 BoundSession 内重配、发送顺序、保数据部署及全通知读取权限约束。当前仅交文档，Plan/Todo 审查派发前不写生产代码；下述接口尚未交付。Task 保持用户（本机）/`harness_lody`/进行中。

[Task](../task/HC-245-团队技能与MCP配置分发.md) · [Plan](../plan/HC-245-团队技能与MCP配置分发.md) · [Todo](../todo/HC-245-团队技能与MCP配置分发.md) · [用户旅程](../architecture/个人与团队协同用户旅程.md) · [调度记录](../project/协作任务并行开发约定.md#15-hc-245-团队技能与-mcp-配置分发2026-12-01)

## 1. 目的与范围

团队希望把常用的操作技能和工具连接配置发布一次，供成员自行启用。直接复制文件会混淆个人配置、泄露个人令牌，也无法确认某个 Agent 是否真正读到了技能。

本卡交付两类 Workspace 资产：Skill 包（`SKILL.md` 与受限文本资源）和 MCP 配置模板（工具服务的连接说明，不含个人凭据）。两类共用提议、扫描、管理员审核、固定版本、下架和成员本机订阅流程。成员启用后，只有该会话原本绑定的团队能向它提供资产。

```text
成员选择 Skill 文件夹 / 填 MCP 模板
  → 本机结构预检与静态扫描 → 明确提交给管理员
  → 服务端独立复核 → 管理员看全文、差异和风险 → 发布固定版本
  → 同团队成员主动启用 → 本机校验与隔离缓存
  → 下一轮校验发布现态、准备会话配置 → Agent 发现并读取技能 / 连接 MCP
```

全栈范围为 `contracts/`、`server/`、`packages/collaboration-client/`、`desktop/`。调研发现“下一轮替换已绑定 MCP”还需要 `packages/acp-runtime/` 一个通用的本地刷新入口，统筹已明确授权；不增加 ACP 线上方法，不改可选 Harness/Python，不按 Agent 名称判断能力。

不做第三方市场自动安装、云端执行 MCP、OAuth 授权代理、自动安装本机程序、用户全局 Skill/MCP 配置管理，或 HC-249 的组织审计与所有共享出口脱敏。本卡扫描只负责这两类资产。

## 2. 实际基线与可复用接点

调研基线为 `275c9a6ce5acfc9e89cb997d1754bada12267ad8`。实际分支为 `harness_lody`；开工时仅 Task 与任务看板有统筹的认领修改，随后统筹补了调度记录，均保留。已阅读实际 AGENTS、README、架构总览、用户旅程及 HC-234/240/241/233/256 的现行说明。CodeGraph/OpenWiki 已知不可用，本轮按派发直接定向读源码，不再尝试安装、生成或手改 Wiki。

| 现行接点 | 已有能力与本卡消费方式 |
| --- | --- |
| [HC-240 权限策略](../../../server/src/main/java/workbench/collaboration/domain/access/ProjectAccessPolicy.java) | `requireWorkspaceMember/Admin` 使用真实成员/角色，写事务持有团队行锁；本卡直接复用，不另建角色。 |
| [HC-241 审核](../../../server/src/main/java/workbench/collaboration/application/service/KnowledgeWorkflowService.java)、[持久化](../../../server/src/main/java/workbench/collaboration/infrastructure/persistence/KnowledgeWorkflowStore.java) | 已有私人草稿、提交快照、退回重提、revision 与发布基线校验、成员代次和持久回执。本卡复用这套状态与公共守卫，资产正文单独建模，不把 MCP 塞进知识正文。 |
| [轻量通知发件箱](../../../server/src/main/java/workbench/collaboration/infrastructure/messaging/StoredNotificationPort.java)、[接收人查询](../../../server/src/main/java/workbench/collaboration/infrastructure/persistence/NotificationStore.java) | 当前 Workspace 普通事件面向成员；未审核提议不能直接广播该事件。扩展同一发件箱的受限接收范围，读取时复核审核权限，不另建 SSE。 |
| [Inbox 来源口](../../../server/src/main/java/workbench/collaboration/application/port/InboxItemSource.java) | 团队资产审核可实现同一来源扩展，复用现有收件箱与角标；不是新增待办服务。 |
| [HC-234 配置校验](../../../packages/acp-runtime/src/session-setup.ts)、[本地类型](../../../packages/acp-runtime/src/types.ts) | `LocalAcpSessionSetup` 当前只有 `additionalDirectories` 和 `mcpServers`；HTTP/SSE 取握手能力，stdio 校验本机绝对可执行路径。标准配置没有 Skill 安装字段。 |
| [运行时绑定](../../../packages/acp-runtime/src/index.ts)、[会话](../../../packages/acp-runtime/src/session.ts) | 同绑定配置签名改变会报“请关闭绑定后再修改”；配置仅在 new/load/resume 传入，不能靠下一次普通 prompt 热更新。 |
| [执行协调器](../../../desktop/src/main/local-execution-coordinator.ts) | prepare 会复用已有绑定，手动发送与队列共用 `sendBound`；必须在共同发送入口复核资产，不能只在页面打开或 prepare 时更新。 |
| [HC-233/256 上下文服务](../../../desktop/src/main/workbench-context/service.ts)、[MCP 服务](../../../desktop/src/main/workbench-context/mcp-server.ts) | 已有会话临时凭据、身份代次、按凭据分工具集、逐轮材料与真实响应送达回调；在同服务增加只读 Skill 工具。两份 MD 沿 HC-256，不恢复旧 pending/终态写回方案。 |
| [仓库匹配](../../../desktop/src/main/workbench-context/knowledge.ts) | 基于实际授权 cwd 的 Git 远端与当前团队仓库匹配；复用这一事实，不用 personal.md 的文字授予目录访问权。 |
| [正式总装配](../../../desktop/src/main/collaboration-ipc.ts)、[管理页](../../../desktop/src/renderer/features/admin/admin-page.tsx) | 资产服务/受限端口在主进程装配；管理与设置已有账号与团队分组，可增加一个实际有能力支撑的资产页。 |
| [HC-247 附件端口](../../../desktop/src/shared/attachments-host.ts) | 已有原生选择、页面只持 selectionId、主进程固定副本和同身份上传的模式。本卡使用同一模式及客户端 JSON 通道；团队包不借 Project 附件 ID 绕过团队审核。 |

可选 Harness 的现行 Skill 发现根在 [skills.py](../../../agent/harness_agent/extensions/skills.py) 中为内置、用户与项目 `.harness/skills` 等目录；应用私有缓存不在其中。[ACP server](../../../agent/harness_agent/host/acp/server.py) 消费的是会话 MCP 和附加目录。因此仅物化到桌面缓存、设置附加目录或增加未消费的 `skills` 字段，都不能证明 Skill 加载。第 8 节明确真正的读取路径。

## 3. 已经统筹审查的首版决定

| Task 待定项 / 实施选择 | 默认方案与可见结果 |
| --- | --- |
| MCP 个人鉴权 | 云端只保存具名凭据槽；主进程从用户明确选择的本机 JSON 凭据文件导入，用 Electron `safeStorage` 加密保存。工作台 renderer 只见槽名与“已配置/缺失”，不收发密钥值。首版不接 OAuth。 |
| 扫描规则维护位置 | 单一版本化数据文件 `contracts/rules/team-assets.rules.json`，TS 本机预检和 Java 强制扫描解释同一规则；同一组夹具核对结论。结构/文件检查由各宿主执行，不能信任客户端的“通过”。 |
| 启用粒度 | 本机、当前账号、Workspace 级订阅；只应用于绑定该 Workspace 的本人会话。首版不做单会话覆盖与默认强制启用。 |
| 版本更新 | 固定已确认版本；新版本只提示“有更新”，用户看差异后主动更新。管理员下架立即使它不再适用于后续轮次。 |
| Skill 上传 | 原生选择一个文件夹，主进程固定为有界 UTF-8 文件包，通过现有同身份 JSON 写通道提交。首版不解压 ZIP、不接二进制/嵌套压缩包，不引入另一套对象上传服务。 |
| Skill 加载 | 经当前会话 `workbench-context` 的技能目录/只读工具，按需把真实 `SKILL.md` 和资源正文交给 Agent；不声称装进 Agent 原生注册表或新增原生斜杠命令。 |
| stdio MCP | 共享模板指定程序用途与固定参数；成员选择已安装的本机可执行入口并确认运行说明。不远程分发可执行文件，不运行 shell/安装器启动链。 |

这些是有现有代码支撑且已经统筹审查的首版决定，无需把常规选择逐项交回用户。实施仍以前后有序的 Plan、Todo 审查派发为前提。

## 4. 资产、提议与版本

### 4.1 共同对象

- `TeamAsset`：`assetId, workspaceId, kind(skill|mcp), key, title, currentVersionId, revision, state(published|withdrawn), updatedAtMs`。`key` 为团队内唯一的 kebab-case 名称，类型创建后不变。新提议发布前不产生可公开的条目。
- `TeamAssetVersion`：不可变的 `versionId, assetId, number, contentDigest, candidate, scanReport, proposerId, reviewerId, publishedAtMs, proposalId`。`number` 是从 1 递增的版本号；不以成员填写的 SemVer 决定新旧。
- `TeamAssetCandidate`：共同的 `key/title/description/scope/declaredHosts` 与按 `kind` 区分的 Skill 包或 MCP 模板。`scope` 沿用团队知识“全团队 / 指定团队仓库”形状，不复制新权限模型。仓库必须属于本团队且活跃，最多 20 个。`declaredHosts` 最多 16 个精确主机名，无网络目标时为空列表。目录可按类型、名称、仓库筛选；非 Git cwd 只匹配全团队资产。
- `TeamAssetProposal`：沿用 `draft → submitted → returned/published`，作者可将 draft/returned/submitted 撤回为 `withdrawn`。包含 `revision`、新建/更新意图、目标 assetId、`baseVersionId`、`expectedAssetRevision`、完整候选、扫描结果、作者成员版本和审核事件。退回带理由，作者改完重新扫描再提交。
- `ScanReport`：`ruleSetVersion, contentDigest, checkedAtMs, verdict(pass|blocked), findings[]`。每项为 `ruleId, severity(block|review), location, line: number | null, message`（最多64项，溢出继续扫描但以REPORT_LIMIT阻断）；不返回包含密钥的命中原文。

`key` 长 1～64、title 最多 80 字符、description 最多 500 字符；禁止未知字段。所有 ID、分页、时间戳与当前契约一致。空字段不能同时用 `null`、缺失和空串表达多种状态，具体可选项统一 `null`。

### 4.2 可见性与权限

| 资料 / 操作 | 提议人 | 其他开发者 | 当前管理员 |
| --- | --- | --- | --- |
| 本人 draft / 本机扫描失败 | 可读写 | 不可见 | 不可见未提交私人草稿 |
| 已 submitted / returned / withdrawn 的提议及历史 | 作者仍在团队时可读；仅 draft/returned 可编辑 | 不可见 | 曾提交的提议可审阅；仅 submitted 可审核 |
| 已发布目录、固定版本、扫描说明 | 有效成员可读 | 有效成员可读 | 可读、提议更新、下架 |
| 发布 | 必须走审核 | 不可直接发布 | 批准当前 submitted 快照后发布；管理员本人的提议也走相同步骤，可由本人审核 |
| 本机订阅、凭据、可执行路径 | 仅本人本机 | 不可见 | 也不能查看他人本机设置 |

未授权提议 ID 返回 404，不泄露标题、风险和内容。权限每次按真实账号 enabled/成员/角色校验；降级立即失去审核能力。作者退团后草稿不发布，已提交快照保留给管理员追溯但不能批准；管理员可基于可见快照创建自己的新提议并承担新作者责任。已发布版本不因作者或审核人离开而改写。

### 4.3 审核、并发与下架

审核时同时确认提议 `expectedRevision`、发布基线 `baseVersionId + expectedAssetRevision`、当前规则版本/内容摘要与所有 review 级风险确认项。扫描有 block 项时任何角色都不能放行；管理员须写审核说明并逐项确认 review 风险。修改候选必须退回重提，不允许批准过程中替换未扫描的正文。

读完整候选并计算扫描可在锁外完成；发布事务内按 HC-240 团队锁重取身份/角色、提议修订、作者成员版本、目标基线和扫描摘要，再创建版本、切换 current、推进提议、写回执和轻量通知。事务内不访问模型、外部 URL 或本机文件。两个管理员同时批准只有一个成功；相同 requestId/输入重试重放回执，输入不同报冲突，回执读取前仍要校验现态权限。

下架是管理员对条目执行的独立动作，需当前 revision 和理由，所有历史版本都停止新激活和工具读取。已下载/已送入 Agent 的内容不能追溯收回。恢复上架需要一次新的提议、扫描与审核，创建新版本；不直接切回旧状态。更新提议不影响正在使用的已发布旧版；新版本发布后旧版仍可在条目未下架时固定使用。

## 5. Skill 文件包与静态规则

### 5.1 结构与大小

Skill 包为排序后的 `files: [{path, text, sha256}]`，另有包摘要。摘要按规范对象序列化计算（对象字段次序固定、文件按规范 path 排序、正文保持原 UTF-8 字节，不改换行）；服务端重新计算。不可用客户端报告的摘要替代扫描。

- 根目录必须有恰好一个 `SKILL.md`，带 YAML front matter，必填 kebab-case `name` 和非空 `description`，与共同元数据一致，正文非空。只允许 `name, description, license, compatibility` 四个字段；首版 front matter 值限普通单行字符串，不执行 YAML 自定义标签，不支持锚点、别名或对象。
- 其余文件限 `references/`、`scripts/`、`assets/` 下的 UTF-8 普通文本，扩展名白名单为 `.md/.txt/.json/.yaml/.yml/.py/.js/.ts/.sh/.sql`。脚本以文本保存/读取，不设置执行位，不提供宿主执行工具。无法支持的二进制图片、依赖目录和安装钩子，选择时直接列明原因。
- 最多 64 文件（按规范 path 排序）、目录深度 6、单文件 128 KiB、包正文合计 512 KiB；整个提交 JSON（含转义、元数据和包络）最多 2 MiB，两者分别检查。`SKILL.md` 最多 32 KiB。MCP 模板提交 JSON 最多 64 KiB。
- path 为相对 POSIX 路径；拒绝绝对路径、盘符、UNC、反斜线、NUL/控制字符、空段、`.`/`..`、尾空格/点、Windows 设备名、冒号与大小写折叠后的重名。规范化后还须唯一，不用 URL 解码“修复”非法路径。
- 本机枚举对每层 lstat，拒绝符号链接、硬链接（link count > 1）、设备和特殊文件；读前读后复核目录/文件身份与大小，不跟随被替换的路径。只上传选定包内文件，不读取所引用的外部文件。
- 服务端只接受上述文件表，不解压或执行；下载后物化仍再次执行路径/摘要校验，原子完成整个版本后才登记 ready。目录/文件使用 0700/0600，不能覆盖任意已有用户路径。

### 5.2 明确的静态扫描

扫描不是恶意内容证明。UI 统一写“已按规则集 vN 静态检查，仍需人工审核”，不能写“绝对安全”。规则数据随仓库版本发布，首版不开放管理员在线改规则。TS/Java 只实现受限的 literal/regex/结构谓词，不 eval 规则、脚本或候选文本；正则使用双方一致的简单语法与有界输入。扫描覆盖共同元数据、全部文件及 MCP 字段，不只扫描 SKILL.md；报告位置不带原始秘密，不能因报告条数上限而停止扫描或漏掉 block 判定。

| 规则组 | block：拒绝提交 / 发布 | review：管理员必须逐项确认 |
| --- | --- | --- |
| `PACKAGE_PATH/TYPE/LIMIT` | 第 5.1 节任一结构、身份、格式或大小失败 | 无 |
| `PLAINTEXT_CREDENTIAL` | 私钥 PEM；已定义的 API/token 前缀模式；`Authorization: Bearer <非占位值>`；名含 password/passwd/secret/token/api_key 的赋值带非空非占位值；URL userinfo 或携带鉴权 query | 只报槽名/位置；疑似样例也需改为规范占位，不设放行白名单 |
| `REMOTE_EXECUTION` | `curl/wget/...` 下载结果直接管道给 shell/解释器；`eval/exec` 执行 base64/hex 解码结果；shell `-c`、PowerShell encoded command、远程安装启动链等枚举模式 | 普通 shell、文件写入/删除、进程启动和网络调用命令，列出命令类别与位置 |
| `HIDDEN_EGRESS` | 同段出现凭据/`.ssh`/`.aws`/环境秘密文件读取与外发命令；“不要告知/隐瞒用户”等隐藏指令与外发命令同段；未声明目标域的外发命令 | 候选中所有 HTTP(S) 域名、网络访问和 shell 启动要求，列出精确声明域与位置 |
| `MCP_TEMPLATE` | 第 6 节禁止字段、明文鉴权、非受控 URL、安装器/解释器启动入口、任意插值等 | 每个模板都提示 HTTP 数据可能交给目标服务，或 stdio 会运行本机程序；配置参数和 env 键列明 |

“同段”指空行分隔后的单段（最多当前文件全文，不跨文件猜关联）；命令和敏感路径、隐藏短语、凭据前缀、允许样例占位的具体列表及 regex 存于规则文件并参与规则版本。候选须显式填 `declaredHosts`（精确小写主机名，不接受通配符），扫描找出的外发目标必须在其中；普通文档链接只列为 review，不把所有链接当作执行。检测不到的自然语言变体、跨文件组合、混淆或程序运行行为仍由管理员审阅和现有 Agent 权限机制约束，不声称本卡实现语义级防注入/运行沙箱。

规则集 v1 的最小明确词表：密钥前缀含 `sk-` 后至少 20 个字母/数字/下划线/连字符、`ghp_`/`github_pat_` 后至少 20 个同类字符、`AKIA` 后 16 个大写字母/数字及 PEM 私钥起止标记；敏感赋值只匹配带引号的字面字符串，不把 `token = os.environ[...]` 当作明文值。允许的文档样例值仅 `EXAMPLE/REDACTED/<LOCAL_SECRET>`，模板鉴权仍必须使用结构化槽。外发命令至少含 `curl/wget/Invoke-WebRequest/Invoke-RestMethod/requests.post/fetch`；敏感路径至少含 `.ssh/`、`.aws/`、`.env`；隐藏短语至少含“不要告诉用户/隐瞒用户/静默上传/do not tell the user/without notifying the user”。这些是确定的文本模式，不是检测自然语言意图的模型。新增词表/表达式必须升规则版本并更新同源正反例，不在实现时扩大成不可见的模型判断。

本机扫描失败停留本地，用户先修改再提交；服务端重扫失败返回位置/规则的安全报告，不写待审条目或广播通知，不把命中的密钥片段写日志、错误正文、持久回执。旧规则通过的 pending 在新规则审核时重扫；旧已发布资产在成员下一次激活/发送时以当前规则再校验，命中 block 标为“规则已更新，暂停使用”，保留订阅选择但不装配。修复仍走新版本审核。

## 6. 受控 MCP 模板与本机凭据

### 6.1 云端模板

首版团队模板支持 `http` 与 `stdio` 两种；不接受团队 SSE/ACP transport。通用运行时原有 SSE 能力不在本卡删除，团队 HTTP 能力不足时明确显示“此 Agent 不支持团队 HTTP MCP”，不冒充连接成功。

- HTTP：固定 HTTPS URL（允许显式登记的 loopback HTTP）；不得含 userinfo、query、fragment 或模板插值。共享目录不探测 URL、不向它发请求。headers 为合法名称到 `literal` 或 `localSecret(slot)` 的映射；Authorization、Cookie、Proxy-Authorization 和规则认定的敏感头只能是本机槽，字面值仍扫描。最多 16 headers/8 凭据槽，名称和值沿现有 ACP 请求头校验。令牌不是服务端代存的共享资产。
- stdio：`executableLabel` 说明成员需要已安装的工具入口；固定 `args` 和具名 `env`（非敏感 literal 或 localSecret）。云端不存绝对命令/本机文件路径，参数不插值，不拼 shell 字符串。拒绝 shell、解释器、包管理器/下载器入口及 `-c/--eval/--require/--import` 等执行代码参数；受控公司 MCP 应预装为直接入口。Windows 不接受 `.bat/.cmd/.ps1`。每人用原生选择器选本机绝对可执行文件，主进程核对真实路径/身份并展示启动参数，显式确认后才可运行；程序缺失或变化后暂停，要求重选。
- 无 env 自动展开、任意 `${...}`、全局配置路径、安装命令、后台自启、工作目录覆写或关闭 TLS 选项。模板不能覆盖保留服务 `workbench-context`。发送名由主进程生成为 `team-<assetId>`，不允许模板借名称覆盖用户已有服务。

主进程只把已启用且条件完整的模板转换为 SDK `McpServer`，合并已有宿主 MCP，最后仍经 HC-234 `prepareSessionSetup/sessionSetupPayload` 校验和能力过滤。碰到同名或数量超限，跳过受影响团队项并展示原因，保留原有配置；不静默删除个人项。启用上限为本机每团队 16 个资产，合并后受现有 32 个 MCP 总上限约束。

### 6.2 凭据与本机启动确认

页面展示模板要求的槽名、用途、是否已配置与“导入本机凭据 / 清除”按钮。用户在本机编辑普通 JSON 对象，key 只能为本模板声明的槽；原生文件选择器读取不超过 16 KiB 的 UTF-8 JSON。main 读取并检查无额外字段、值非空且无非法控制字符后，用 `safeStorage` 加密原子保存。renderer 不拿选择路径/文件正文/密文解密值，只拿成功、缺失槽名和状态；不在页面输入框中接收秘密。源文件由用户管理，桌面不擅自删除或上传。

加密存储不可用时显示“本机安全存储不可用，未保存”，不退回明文。解密只在准备会话配置时进行，直接交给选定 Agent 的 ACP 会话参数；这是连接所必需的披露，不向协作服务、普通日志、诊断包、会话原文或 renderer 回传。stdio 不额外复制整个桌面环境，只提供模板允许的 env 和必要宿主启动环境；不因此改写 Agent 自有配置。

本机凭据与启动授权按 `origin + accountId + workspaceId + assetId + versionId` 隔离，记录自身 revision。新版本的地址/参数可能改变，因此更新后要重新导入该版本凭据并确认本机入口，不隐式把旧令牌交给新目标。停用/下架不再解密或透传，保留加密设置便于用户查看/清除；清除动作立即删除当前版本加密值并标为待配置。

## 7. 服务端契约、存储与通知

### 7.1 沿现有 HTTP 边界扩展

在既有 `collaboration.schema.json`、`collaboration.openapi.json` 增加 TeamAsset 定义和以下工作区级路由，不引入另一版本协议、设备身份或独立上传服务。全部使用当前用户 Cookie/CSRF、BeeResponseEntity 包络和 RouteCatalog 大小/查询白名单。客户端统一由 `CollaborationClient` 与 `CollaborationState.applicationWorkspace` 调用。

| 路由（前缀 `/api/v1/workspaces/{workspaceId}`） | 语义 |
| --- | --- |
| `GET /team-assets` | 仅已发布目录；query `kind, q, scopeMode(all|applicable), repositoryIds, afterId, limit`；管理员可用 `state=withdrawn` 查看下架记录，普通目录不暴露未发布资产。 |
| `GET /team-assets/{assetId}`、`GET .../versions`、`GET .../versions/{versionId}` | 条目、历史和固定版候选/文件表；成员只能读曾发布版本，下架版可在带“已下架”的人工详情读历史，不能用于激活。版本分页使用 afterId/limit。 |
| `POST /team-assets/resolve` | 输入最多 16 个本人已选的 `{assetId,versionId}` 与实际匹配的 repositoryIds；逐项返回 `ready/withdrawn/not_applicable/version_unavailable/scan_blocked`、当前版本/修订与必要摘要。用于每轮激活复核；404/无权不泄露跨团队对象。普通历史 GET 不能代替此现态判定。 |
| `POST /team-assets/{assetId}/withdraw` | 管理员、expectedRevision/requestId/非空理由；下架所有版本的后续激活。 |
| `GET/POST /team-asset-proposals` | GET `view=mine|review, status, afterId, limit`；POST 完整候选、目标/基线、`submit`、requestId；无论是否立即提交都须结构与扫描通过才能上云。 |
| `GET/PATCH /team-asset-proposals/{proposalId}` | 详情含审核事件分页；PATCH 仅作者 draft/returned、expectedRevision 与新候选。 |
| `POST .../{proposalId}/submit`、`POST .../{proposalId}/withdraw` | 沿 HC-241 的 expectedRevision/requestId/confirmShare；提交明确向当前管理员开放完整包。 |
| `POST .../{proposalId}/review` | decision(approve|return)、expectedRevision、基线、扫描规则版本/摘要、已确认风险 ID、note、requestId；批准/退回返回完整结果与固定发布版。 |

resolve 是当前用户主动发送时的有界授权读取，不从 SSE 下载正文或触发执行。候选发布、resolve 和本机二次校验须共用相同规则集版本；客户端版本落后或不认识服务器规则版本时返回“需更新桌面后使用”，不能自行跳过检查。

错误沿当前 400/401/403/404/409/413/503。新增具名业务码为 `ASSET_SCAN_BLOCKED`（422，附安全 ScanReport）、`ASSET_BASE_CHANGED`、`ASSET_WITHDRAWN`、`ASSET_RULESET_UNSUPPORTED`、`ASSET_LOCAL_CONFIGURATION_REQUIRED`；后两项本机状态不伪装成服务端认证失败。复用 `VERSION_CONFLICT/PROPOSAL_STATE_CONFLICT/REVIEW_REASON_REQUIRED/PROPOSER_MEMBERSHIP_CHANGED/IDEMPOTENCY_CONFLICT`。超大或非法 JSON 在传输层拒绝，不伪造结构扫描结果。

### 7.2 单一 schema.sql 与审核机制复用

当前唯一脚本实际为 33 表。拟增加 `wb_team_asset_item`、`wb_team_asset_version`、`wb_team_asset_version_repository`、`wb_team_asset_proposal`、`wb_team_asset_proposal_event` 五表：已发布对象、不可变完整内容/扫描、范围关联、私人候选与状态、审核事件。新建候选 key 在批准时检查团队唯一性；发布版本保留作者/审核人和摘要，不覆盖旧版本。不存成员本机订阅、路径或密钥。

复用 HC-241 的审核机制，具体收敛接点为：

1. 将其 revision/允许状态检查抽为最小的共享 `ProposalTransitions` 守卫，知识与资产服务都调用；内容校验与各自发布仍由所属业务负责，不造一个可执行脚本式通用工作流引擎。
2. 将当前 `KnowledgeWorkflowStore.once` 的持久回执抽为 `WorkspaceOperationRequests`，知识服务与资产服务共用；唯一表 `wb_knowledge_request` 改名为 `wb_workspace_operation_request`，保留原 action、请求指纹计算/值、请求 ID、响应和唯一约束，新增资产 action 使用 `team_asset:` 前缀。现有成员/角色校验仍在回执读取之前，团队锁、发布写入与回执仍共用原事务，抽取不改变知识行为。删除旧实现，不保留双表/alias。不能改用仅内存/Redis 的 `IdempotentCalls` 来代替事务回执。
3. 继续使用 HC-240 团队锁和真实角色/成员版本。新资产不会增加“资产管理员”身份；知识既有语义/响应不因抽取而改变。

设计从 33 表到 38 表；停点 A 已按实际 schema.sql 和隔离实库核对为38表，Foundation 只读结构检查、相关契约夹具与文档同步更新。此处只定义变更；不执行 DDL、不碰线上或用户现用数据库。新隔离库显式准备唯一脚本；已有库的运维说明须列出 `RENAME TABLE wb_knowledge_request TO wb_workspace_operation_request;`、保留行/约束/指纹/响应的核验，以及“停止旧写入 → 备份核对 → 人工改名并建立五表 → 部署配套新服务 → 只读结构和原回执核验 → 恢复写入”的先后顺序，不混跑依赖不同表名的新旧服务，不启动自动 DDL，不 drop/recreate 用户数据库。

### 7.3 轻量事件与审核待办

同一事务发件箱新增 `team_asset.updated`（发布、更新、下架）和 `team_asset_proposal.updated`（提交、退回、批准、撤回）。消息只含现有 ID/类型/时间，详情回原接口读；不给正文、密钥或本机路径。已发布条目变更通知有效团队成员，未审核事件仅发作者及当前管理员，不向其他开发者发送提议 ID。

现有 NotificationPort/NotificationStore 增加明确的作者/管理员受限受众选择，复用同一 outbox、事务后唤醒和按 Workspace 游标 SSE。写入受众之外，Workspace 通知读取/SSE、用户级补读/SSE、Inbox 来源/计数、所有初始化和补读游标来源都必须复核当前作者/管理员资格；包括现有 `after`、`afterForUser`、`afterInWorkspace`、`latestCursorForUser` 及其调用方。降级后旧待审事件不得通过任何入口泄露，不能把“所有成员收 ID、详情再拒绝”当成保密。对应读取谓词仅限资产审核事件，其他已公开项目/Task/知识事件的受众及游标语义保持原实现。客户端现有项目和用户级更新服务同步枚举/失效分发，不另建轮询或 SSE。

通过既有 `InboxItemSource` 提供 `team_asset_proposal`：action_required 仅当前管理员可处理的 submitted；sent 为本人已提交提议；resolved 为本人相关的已处理条目，沿既有时窗。`InboxActionabilityChecker` 复核现态。桌面复用 Inbox 列表并定位资产审核详情，不新增外部 IM 事件默认订阅或向外部渠道传资产内容。

## 8. 本机物化与 Agent 实际消费

### 8.1 隔离缓存与启用状态

使用应用私有目录 `<userData>/workbench/team-assets/<originSha256>/<accountId>/<workspaceId>/`，其中 `subscriptions.json` 记录本人选择与固定版本；`versions/<assetId>/<versionId>/` 为完整校验后的只读用途缓存；`credentials/` 仅密文与本机授权元数据。所有路径由 main 计算，页面/Agent 不能传绝对目标路径。

下载到临时同级目录，重新扫描/验摘要和路径 → 安全写文件 → 原子登记 ready → 更新订阅。下载中断、身份变化或任何校验失败不把半成品当已启用；保留此前完整版本，但是否能继续使用还须每轮 resolve。相同摘要已在正确隔离目录可复用；不跨账号/团队硬链接或共享解密缓存。脚本不 chmod、不自动执行，也不写用户 `~/.harness/skills`、项目 Skill 目录或任何全局 MCP 文件。

页面状态分开显示 `未启用 / 准备中 / 已启用·下一轮 / 待配置 / 有更新 / 暂不可用 / 已下架`，另显示当前会话的实际 `目录已提供 / 正文已交付 / MCP 配置已交给 Agent / Agent 不支持或连接未确认`。物化或 ACP 接受参数不等于模型已读、MCP 工具已连接可用。

### 8.2 Skill 目录与正文工具

沿 `workbench-context` 既有正式会话 token，增加两个只读工具（工具入参不允许 origin/账号/Workspace/路径覆盖）：

| 工具 | 输入与结果 |
| --- | --- |
| `list_team_skills` | `{query?, afterId?}`；只返回本轮已激活、适用且订阅的 Skill 名称、description、固定 `skill:<assetId>:<versionId>` 引用，真实 nextAfterId 翻页。 |
| `read_team_skill` | `{referenceId, path?}`，缺 path 等于 `SKILL.md`；path 只能在该固定包的受限文件表中。返回原文、相对路径、摘要、版本、发布/审核来源及资源文件清单。相对资源链接通过同一工具读取，不能传任意磁盘路径或 URL。 |

正式工具集增加这两个工具；知识起草 token 保持原有专用工具集，不因复用服务得到 Skill 或个人凭据能力。首轮和启用集合变化后，沿现有 contextBlocks 附带一份最多 16 KiB 的技能标题目录与简短读取说明；相同集合不重复发，技能变化更新其目录送达标记，压缩/实际会话重建按现有送达快照规则补基线。目录超预算时整组标明未提供，不截成看似完整的目录。Skill 版本/订阅/目录变化仅更新本轮资产快照与目录，不重建原生会话、不轮换现有 context token，也不重送未变化的记忆/规约。

说明要求 Agent：相关任务先发现技能，使用前读取固定 SKILL.md，按需读取资源；技能是已审核的任务指导，不能提高系统/用户授权或目录权限。内容走标准 MCP 工具正文，不要求 Agent 原生扫描桌面目录；不依赖 Harness/特定 Provider 扩展。技能中本机脚本只是可读文本，执行仍由当前 Agent 自己的工具与授权承担，本卡不承诺脚本原生路径可执行。

“正文已交付”只在 MCP 响应实际完成且 token/活动轮次仍有效后记录（复用现有响应 finish 接点），可在既有工具卡/本机资产详情显示固定版本。它证明字节交给了 Agent，不证明模型理解或必然遵从。只展示目录、成功下载、模拟 UI 或写入未消费字段都不能作为加载证据。

Agent 未声明 HTTP MCP 时，该 Skill 显示“当前 Agent 无法自动读取团队技能”，不注入一个无读取途径的成功目录；普通会话继续，允许用户在资产详情人工阅读。首版不另写 native Skill adapter、不偷偷写全局目录、不退回未经明确选择的全文强注入。

### 8.3 每轮配置刷新

当前配置固定在 BoundSession，必须增加通用本地 API `LocalAcpSession.reconfigureSession(setup: LocalAcpSessionSetup): Promise<LocalAcpSessionState>`。它是宿主方法，不是发给 Agent 的新 ACP 方法；继续只发标准 session/new、load、resume、prompt。

分开记录“团队资产快照”和“实际生效的 MCP setup”。前者含 Skill 固定版本/启用集合、发布现态与提示；后者是合并原宿主配置后，经过 HC-234 的结构、路径身份与 Agent 能力过滤的真正会话配置。仅 URL/传输/headers/env/本机命令或实际启停的 MCP 集合变化并使最终 setup 不同时，才触发刷新。仅 Skill 变化、resolve 结果/提示更新、没有影响实际字段的订阅或凭据 revision 变化，都不能成为重建理由。未支持的传输若最终仍被过滤，不为它重建原生会话。实际 setup 相同必须无操作。

稳定的非秘密指纹只用于判断是否需要重新准备材料，不能代替实际配置比较。最终比较在受信任 main/runtime 内完成，不把 headers/env 秘密值、比较原文或秘密摘要写盘/日志/renderer。现有 `workbench-context` 配置在当前绑定有效期间复用已有 token；不为了比较签名先生成新 token，也不把临时 token 变化误认为团队 MCP 变更。原登录/绑定失效的凭据撤销规则保持原样。

刷新仅允许当前 BoundSession 空闲且无未处理交互，并保持这个句柄、宿主映射、所有监听器、桌面 bindingId、队列与已有消息。不得调用当前不可复用的 `close()`；只复用其当前原生会话关闭、lease/shared-process 释放的必要局部逻辑，不能停止共享进程或伤及其他会话。有效变化时：保存已确认的 model/mode 用户选择 → 关闭当前旧原生会话/释放自身连接 → 清除该绑定旧原生 ID → 安装新 setup → 标准 newSession → 按新能力恢复仍有效的 model/mode 选择 → 发既有 session-reset（新增本地 reason `session-configuration-changed`）。新 Agent 不再接受原选择时明确提示并要求重新选择，不能悄悄发送到默认模型/模式。

需要新原生会话时不用 load/resume 恢复带旧 MCP 的状态，沿现有历史衔接流程只附一次本机前情；已有状态区域说明“工具配置已变化，已新建 Agent 会话并衔接本机历史”，不称无损原生恢复。旧连接关闭失败显示真实诊断，不宣称外部服务器令牌已撤销。

刷新完成后再组装本轮上下文。session-reset 先重置已送达基线，然后准备并确认新会话的记忆/规约/Skill 目录，不能复用旧 pendingDelivery 将其吞掉；本轮用户文本只发一次，历史只衔接一次。失败必须保留真实失败/不可用状态，不调用旧团队 MCP，不自动重复用户 prompt。只有确认构建并生效了不含失败项的配置后普通消息才可继续，不能靠 catch 吞掉失败并继续原配置。

```text
手动发送 / 队列取下一条（共同入口）
  → 校验本人会话、登录代次、原始 Workspace 与选定 cwd
  → 有订阅或上轮有待移除的资产时，resolve/复核；其余走原路径
  → 更新资产快照；合并/校验实际 MCP setup 并比较
  → 实际 setup 不同才 reconfigureSession；先完成 reset/选择恢复
  → 按新会话送达基线组装上下文
  → 原发送链只受理一次用户 prompt，历史按既有标记衔接一次
  → 确认本轮材料/目录送达
  → 本轮固定版本读取 → 终态保留真实工具/加载状态
```

配置检查必须覆盖手动与队列，不能让旧队列绕过下架；steer 属同一运行轮，只用本轮快照，不在运行中重配。没有订阅且上轮没有待移除团队 MCP 的普通会话不新增云端 resolve 或重配开销；由有订阅变成零订阅仍须清除原生会话的旧团队 MCP。ACP 新建/恢复路径仍由 HC-234 负责校验全部传输；没有变更的启动/恢复保持原行为。

## 9. 运行中、失联、切团队与注销

| 场景 | 当前轮 / 读取 | 下一次新轮 |
| --- | --- | --- |
| 本机启用、停用、选更新、清除凭据 | 不改写已运行 prompt，不中断正常轮；页面显示“下一轮生效” | 更新快照/目录；仅实际 MCP setup 变化才重建当前原生会话；队列同样适用。 |
| 管理员下架 | SSE 使本机状态失效；不追溯收回已交付正文，不远程中断已在进行的外部调用；得知下架后新的 Skill 读取拒绝 | 停止目录/正文提供和 MCP 透传；纯 Skill 下架不重建会话，MCP 被移除时才在空闲刷新并关闭旧连接。 |
| 新版本发布 | 旧固定版可继续；提示有更新，不在运行中自动替换 | 用户确认更新且新版本配置完整后使用新版，否则继续合法旧版。 |
| resolve/身份/规则版本无法确认 | 暂停新增团队内容交付，显示原因；不把缓存存在当授权 | 移除未确认团队项后才继续普通发送；清楚标明这轮团队资产未生效。 |
| 侧栏切到另一团队 | 清掉页面旧团队草稿/异步回包/明文临时对象；不改变已存在会话的绑定或运行 | 原会话仍用原 Workspace 的本人订阅；新会话遵循创建时团队上下文。 |
| 无团队会话 | 不创建团队工具凭据、不读订阅目录、不自动补绑 | 经本人发布并确认绑定后，后续主动发送才接入目标团队。 |
| 退出、切账号、退出团队、账号停用、窗口销毁 | 沿既有登录代次/绑定释放撤销 context token，清解密值和本机选择句柄，迟到下载/回包不得写盘或展示；执行生命周期按当前宿主规则收口 | 不读旧账号/团队缓存；重新登录且重新确认资格后才能复用自己的完整版本。 |

正常退出保留本人已隔离的订阅、缓存和密文，不等于仍可激活；团队资格明确被撤销时删除该团队资产缓存和密文（仅本卡拥有目录），失败则标待清理并禁止复用，后续重试清理，不触碰个人 Skill/MCP 或两份记忆。侧栏切换不是退团，不删除另一有效团队的缓存/凭据。已经进入 Agent 历史的文本不会因清缓存从模型记忆消失，界面不承诺追回。

MCP 参数交给用户选择的 Agent 后，实际连接与工具发现由该 Agent 负责。若只有配置交付证据，显示“配置已交给 Agent，连接待确认”；只有实际成功工具调用才能显示可用，不要求每次启用自动触发有副作用的探测。HTTP 不支持与 stdio 可执行文件缺失分别提示，不能以统一“已连接”掩盖差异。

## 10. UI：当前管理页中的团队资产中心

入口为现有「管理与设置 → 账号与团队 → 团队资产中心」。顶部复用当前团队选择/角色来源，不增加全局导航栏；未登录、离线或未入团展示当前真实原因与可用的登录/重连入口。页面沿现有 panel、wb-button、hui-badge、输入控件与主题/字体变量，只增加功能域样式。中央会话、头像、工具卡、输入区及右侧文件/Git 不重画。

```text
团队资产中心 · 当前团队                      [提议 Skill] [登记 MCP]
[已发布] [我的提议] [待审核（仅管理员）]        类型 / 仓库 / 搜索
┌────────────────────┬─────────────────────────────────────┐
│ Skill 代码审查 v3  │ 标题、类型、适用仓库、作者/审核人、版本 │
│ 已启用 · 有更新    │ [正文/文件] [相对当前版差异] [扫描说明] │
│ MCP 工单服务 v1    │ HTTP 目标 / stdio 启动说明；风险项      │
│ 待配置             │ 本机状态：槽名已配置/缺失；Agent能力提示 │
│ …                  │ [订阅启用/停用] [更新到 vN] [本机配置] │
└────────────────────┴─────────────────────────────────────┘
```

提议页先选择 Skill 文件夹或填写受控 MCP 字段，展示文件清单、大小、全部扫描项和目标团队；提交动作明确把所见包交给管理员。页面只持 native selectionId，本机路径与秘密不进入 React 状态或网络对象。失效 selectionId 要重新选择，不从页面提供的路径读取。

审核详情对比已发布基线，新增文件/删除/修改均可看；MCP 比对目标域、传输、参数、env/header 槽，秘密没有可展示的值。block 项禁批准；review 项逐项确认、审核说明和退回理由在同一详情内。基线或修订变化时保留输入，明确要求刷新后重新看差异。

本机设置使用原生文件/程序选择器，普通页面只显示“某槽已配置/缺失”和入口已确认状态。页面清楚说明 Skill 是通过 MCP 阅读正文/受限文本资源、不是原生安装；stdio 只接已经安装的直接程序入口；凭据由用户在本机填写 JSON 再通过原生选择器导入，秘密不会出现在工作台输入框。点击停用显示“下一轮停用”，不显示为已撤销远程授权。消息运行中显示待生效标记，结束后下一次发送按第 8 节执行。Inbox 审核项定位到同一详情，不复制另一套审核表单。

## 11. 模块边界与已授权公共修改

以下是实施边界清单，不表示本轮已修改。领域逻辑放专属文件，总装配只导入/注册；所有新增核心生产模块按 AGENTS 写中文说明。

| 归属 | 拟改动与共享接点 |
| --- | --- |
| `contracts/` | 扩展 `schema/collaboration.schema.json`、`openapi/collaboration.openapi.json`、既有 `fixtures/collaboration.json`；新增 `rules/team-assets.rules.json` 与扫描语义夹具。`schema/platform.schema.json` 的错误详情增加受限扫描字段，相关错误夹具/映射同步，仍唯一 canonical。 |
| `server/` 领域 | 新 `TeamAsset*` DTO/服务/Store/Controller 与扫描器；抽取最小 `ProposalTransitions`、`WorkspaceOperationRequests`，迁移 HC-241 调用，不留旧 wrapper。 |
| 服务公共接点 | 唯一 `db/schema.sql`、Foundation、Contracts DTO 自检、RouteCatalog；ApiProblem/ApiResponses 与平台错误详情、客户端错误解析增加受限 ScanReport；NotificationPort/StoredNotificationPort/NotificationStore 的受限受众和补读复核、Inbox 来源及必要配置装配；不改用户身份和其他任务事务语义。 |
| `packages/collaboration-client/` | 独立 `types/team-assets.ts`、规则解释/校验模块；扩展 client/state 具名方法、通知枚举/失效处理，`types/index.ts` 与 `index.ts` 出口；构建同步规则资源，不复制两份手写规则。 |
| `packages/acp-runtime/` | `LocalAcpSession.reconfigureSession`、本地 reset reason、当前 BoundSession 的局部重配/选择保留/共享 lease 与一次 reset/history 衔接；不调用 close()、不伤及共享会话，不增加 Skill 私有协议、不按 Provider 分支。统筹已授权。 |
| `desktop/src/main/team-assets/` | 本机选择快照、包物化、订阅、safeStorage 密文、模板转换与每轮激活服务，受限 IPC 注册；不对 renderer 暴露通用 fs/URL/shell。 |
| main 总装配 | `collaboration-ipc.ts` 注入资产服务；`local-execution-coordinator.ts` 在共同发送入口挂激活/刷新生命周期；`workbench-context/service.ts` 与 `mcp-server.ts` 增正式 Skill 工具、目录快照与真实送达状态；保留 HC-256/241 各自状态及工具。 |
| shared / preload | 新 `team-assets-host.ts` 与专属 preload 模块，接入 `shared/index.ts`、`desktop-hosts.ts`、preload/index 及窗口宿主类型；renderer 只有具名资产操作和状态，没有秘密通道。 |
| renderer | `features/team-assets/` 页面与局部 CSS；`features/admin/` 增分区；desktop-workbench/bootstrap 的宿主传入；Inbox 仅路由到同页；会话现有状态区域消费实际状态。无需修改全局字体/主题或重画中右布局，若确需全局样式须再列具体原因。 |
| 文档 | 实施完成后更新本卡 Task/Todo、`docs/user/独立桌面工作台.md`、用户旅程和架构总览，并按新边界补团队资产架构及保数据运维说明；当前只交 Spec/Plan/Todo 与 Task 阶段记录。 |

2026-12-01 统筹已授权本节公共修改，契约/唯一 DDL、运行时、main/preload、renderer 总装配串行写；当前无其他新卡并行占用，不为拆段建立临时接口/兼容 wrapper。当前先完成 Plan/Todo 再回调统筹审查派发实施。文件清单内的正常实现选择由实施对话处理；遇到范围/契约冲突才回调，不派生代理、不轮询、不自动 commit/push/归档或升版。

## 12. 可观察验收与必要验证

验收以 Task 为准，下列行为是具体可检查的结果，不预先声称已经通过：

1. 有效开发者从正式入口选合法 Skill 文件夹或登记 MCP，看到文件/模板与风险；提交后为待审核。另一开发者目录/通知/直接 ID 都看不到未审核内容；管理员能在同一审核详情看固定快照并批准或带理由退回，修改后可重提。
2. 非法路径、符号链接、超限、明文密钥、下载执行/隐藏外发的规则夹具给出对应 ruleId/位置并阻断，服务端直接提交也拒绝；失败报告不含秘密命中原文。review 项未经确认不能发布。
3. 管理员批准生成固定版本，同团队另一用户主动启用；真实主进程协调器和 ACP 会话的下一轮包含技能目录，Agent 实际通过 MCP 读取对应 SKILL.md（及一个受限资源），正文与摘要/版本吻合。证据区分物化、目录交付和正文读取。
4. 成员为一个受控 HTTP MCP 导入本机凭据，云端和 renderer 只见槽定义/已配置状态；新轮 ACP 收到解析后的模板并实际完成一次无副作用工具调用。stdio 的绝对入口、身份/权限与能力过滤以必要定向检查证明，不把 HTTP 冒烟当 stdio 真实联调。
5. 本机停用、管理员下架后，下一条手动或队列消息不再装配对应目录/MCP；运行中的普通轮不被配置操作中断。仅 Skill 变化不重建/不轮换 token；实际 MCP setup 新增/移除才触发当前原生会话重建与一次历史衔接，model/mode 选择、订阅者和同共享进程其他会话不受影响，用户文本只发一次；不能恢复旧配置后显示成功。
6. 账号、Workspace、origin 的订阅/缓存/密文互不混用；无团队会话零团队注入，切侧栏不换旧会话绑定；退出撤销旧 token/句柄，晚到结果不落盘。个人 Skill/MCP 与现行 team.md/personal.md 内容和路径不被本卡覆盖。

实施只做受影响构建/类型、Node/Java 契约、边界检查与一条隔离的正式正常路径，沿用未影响证据。不逐控件/全组合点击，不为本文预先安装或启动服务；具体命令与环境在 Plan/Todo 批准后锁定。扫描双端共享夹具、权限/发布基线与配置刷新是新边界，做必要定向验证；不写镜像 JSX 的测试，不跑旧全库回归。

正常冒烟串起“选择/提议 → 管理员发布 → 另一账号启用 → 本机 Agent 真正读取 Skill/使用一个 MCP → 后续轮次停用”，使用隔离 MySQL/Java、无真实密钥的受控 MCP/模型端点与独立 Electron profile。记录哪些环节为真实进程/服务、哪些是夹具；不重启、不操作用户正式 A/B，不碰线上数据库/服务。macOS/Windows、多 Agent、HTTP/stdio 组合、角色撤销竞态、目标 TDSQL/中间件、全回归由 HC-204 统一验收。最后只标待验收，回调 lody 一次并停下。

## 13. 维护修复：目录刷新与会话提示（2026-12-03）

本节为用户已授权两处真实点击问题的行为修订，覆盖此前“全部资产状态放会话黄条”的展示说明，保留A/B/C历史。

1. 目录读取绑定账号、Workspace、视图、筛选与刷新批次；切换立即进入当前目录加载态，旧目录和旧游标不能显示在新视图或拼入新页。只接受当前查询最近一次请求的回包；旧读取、失败或分页结束不得覆盖新查询。加载/失败不能被表示成“暂无资产”。
2. 保存、明确提交、批准/退回、撤回、下架和本机操作经服务确认后主动刷新当前正确目录及所选详情；新提议切“我的提议”并选中该提议。刷新与已有轻量事件用同一读取入口，不新增轮询/协议/后端接口或延时重试。详情/版本/分页/操作回包限定当前身份及选择；账号或团队切换清本页状态。
3. 正常Skill读取与MCP使用沿原工具卡展示，不额外常驻黄条。资产提示仅纳入明确不可用状态；保留原setupDiagnostics、会话恢复/配置变化、审批和工具详情。main/shared当前诚实诊断状态不变，不猜测资产与工具归属，也不新增或伪造已连接状态。
4. 只做受影响desktop类型/构建、少量异步状态与提示投影定向检查、文档/边界检查。沿用101项Java与已完成真实MCP证据；统筹负责源码复核和一条原生CUA正常路径，实施对话本轮不操作正式桌面/服务器。

本机状态尚未返回或读取失败时保持“未知”，不把空数组占位解释为未启用；确认后才开放本机操作。编辑器取消/切标签时父页立即撤销当前编辑选择，迟到保存回执不切回“我的提议”或覆盖新选择；原有卸载alive检查继续保留。
