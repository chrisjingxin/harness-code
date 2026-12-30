# 内网 AI 执行指南：Linux 流水线跨平台打包并发布 Harness Agent Windows 包

本文档面向企业内网环境中的 AI 助手与发包维护者，说明如何在 **Linux 流水线**（如 `Node.js 22` 构建引擎）上跨平台组装出可直接给 **Windows x64** 终端运行的纯底层 Agent 内核包 `@za38.03/harness-agent-win32-x64`（同时保留 Windows 本机打包与真机冒烟方法），并交付给 `@za38.03/agent-ui-creator` 自动拉取使用。

> **当前实际通道是第六节的“对象存储固定单目录分发 + Creator 自动后台升级”**：制品精简后仍有约 30 MB（解开约 97 MB），内网 npm 仓库对单包体积有上限，发布会被拒绝。打包产物仍由 `npm run package:agent:ci` 生成，上传到内网对象存储的**同一个固定目录**；Creator 侧配置固定 `manifestUrl` 与兼容范围 `versionRange: ">=0.2.0-0 <0.3.0"`，用户启动 Creator 时无阻塞后台预下载新版，下次重启自动生效。第三、四节的 npm 发布流程保留为备选通道。

---

## 版本策略改造留痕（供内网 AI 快速对齐）

为实现「`harness-code` 独立发版更新内核，无需每次重发 `@za38.03/agent-ui-creator`」，已在 `harness-code` 与 `AgentUICreator` 双仓完成以下联动改造（内网 AI 后续发版、合码、排障均应按新契约执行）：

1. **`harness-code` 侧变更（[ci-build-agent.mjs](../../scripts/packaging/ci-build-agent.mjs)）**：
   - **产物文件名改为带版本号的不可变文件名**：`npm run package:agent:ci` 默认产出 `dist/harness-agent-<version>-<platform>-<arch>.tgz`、`dist/harness-agent-<version>-<platform>-<arch>.tgz.sha256` 与 `dist/agent-manifest.json`（清单内 `file` 自动指向带版本号的 `.tgz`）。这样所有历史与新版 `.tgz` 可安全共存于对象存储**同一个固定文件夹**中，避免手工上传覆盖旧包、导致在线客户端下载一半失败或命中代理缓存（若旧流水线强依赖无版本号的固定名，可显式追加 `--fixed-filename` 兜底）。
   - **修复 `--npm-version` / `HARNESS_NPM_VERSION` 清单版本脱节缺陷**：`writeAgentManifest()` 与 `stampRootPublishMetadata()` 改为优先使用本次实际构建的 `result.version` 与 `result.npmPackage.name`（缺省再回退读取 `agent/package.json`），彻底避免 `agent-manifest.json` 与 tarball 内 `bundle-manifest.json` 版本不一致。
   - **构建结束日志明示两步手工上传顺序**：先上传新版 `.tgz`（及 `.sha256`，保留旧 `.tgz`），再覆盖上传 `agent-manifest.json`。
2. **`AgentUICreator` 侧联动变更（供内网 AI 知晓上下游契约）**：
   - `packages/creator/package.json` 的 `harnessAgent` 由精确锁死 `"version": "0.2.0"` 改为兼容范围 `"versionRange": ">=0.2.0-0 <0.3.0"`（`manifestUrl` 指向对象存储固定目录里的 `agent-manifest.json`，内网发包时填一次，之后 `0.2.x` 小版本升级均**无需改 Creator 也不需重发 npm**）。
   - 本机缓存由单目录 `agent/` 升级为**多版本并存 + 原子指针**：`%LOCALAPPDATA%\HarnessWorkbench\versions\<version>-<sha256前8位>\` + `%LOCALAPPDATA%\HarnessWorkbench\current.json`（兼容读取旧 `agent/` 目录平滑过渡；目录名带 SHA 前 8 位，同版本号重打热修也不会与 Windows 运行中进程冲突）。
   - **启动体验（档位 B，零阻塞）**：启动 Creator 时立即用本地已有版本运行，后台异步拉取 `agent-manifest.json`（3 秒超时，断网静默）→ 只要远端 `version` 或 `sha256` 变化且在 `versionRange` 内，即后台下载解压到独立版本目录并原子切换 `current.json`，终端仅输出一行轻量提示“下次重启 Creator 自动生效”；若本地尚无任何内核（如 pnpm 跳过了 `postinstall`），启动时自动开始下载并在首次对话连接前无缝等待就绪。
   - **自动 GC（默认保留最多 2 份）**：每次同步自动保留当前版本 + 上一版本（并跳过正在运行被 Windows 锁住的目录），且支持通过把旧 `agent-manifest.json` 覆盖回对象存储实现**秒级回滚**（客户端本地缓存还在时 0 流量切换）。
   - 支持设置环境变量 `HARNESS_AUTO_UPDATE=0` 临时关闭后台自动更新。

---

## 一、本仓库已完成的能力改造（无需重复开发）

1. **包名与版本统一真相：[agent/package.json](../../agent/package.json)**：
   - 显式声明 `"name": "@za38.03/harness-agent-win32-x64"` 与 `"version"`（不加入仓库根 `workspaces`，不触发桌面端 workspace 的 `check:boundaries` / `release:check` / `package-lock.json` 联动）。
   - 以后发 beta（如 `0.2.0-beta.1` → `0.2.0-beta.2`）或正式版（`0.2.0` → `0.2.1`），**直接改 `agent/package.json` 的 `"version"` 即可**，流水线配置一行不用改。
2. **Linux 跨平台打包 Windows x64 能力（[package-agent.mjs](../../scripts/packaging/package-agent.mjs) + [apply_deepagents_patch.py](../../agent/scripts/apply_deepagents_patch.py)）**：
   - `agent/uv.lock` 内全部第三方依赖均有预编译 Windows x64 wheel（`0` 个源码编译 sdist），因此 Linux 上无需编译，只需：
     1. 从内网对象存储/制品库拉取 Windows 可重定位 CPython 压缩包并校验 SHA-256；
     2. 通过 `uv export --project agent --frozen --no-dev --no-emit-project` 导出带哈希依赖清单（自动排除未用的 `anthropic` 与 Google GenAI 依赖，保留 `pywin32`/`colorama` 等 Windows 条件依赖）；
     3. 通过 `uv pip install --no-deps --require-hashes --only-binary :all: --python-platform x86_64-pc-windows-msvc --python-version 3.12 --target ...` 直接解包 Windows `.pyd`/`.dll`（保留 `pywin32` 等相对路径 `.pth`，剔除 `tests/` 与未使用的集成子模块，并规避 `acp/task` 目录名误报）；
     4. 纯 Node 写入 `harness_agent` 本体与标准 `.dist-info`（不依赖 Linux 宿主机 Python 版本 >= 3.11）；
     5. 通过 `apply_deepagents_patch.py --site-packages <dir>` 在 Linux 上直接完成 DeepAgents 无 Anthropic 补丁与 SHA-256 校验；
     6. 执行**跨平台静态二进制门禁**（校验 `python.exe` 与所有 `.pyd`/`.dll` 为合法 Windows PE64 `0x8664`、ABI 标签与目标 Python 一致、`0` 个 `.so`/`.dylib`、`0` 个 `__pycache__`、`0` 个符号链接、`python/Scripts` 无 `uv.exe` 残留、DeepAgents 补丁标记存在）。
3. **统一 CI 构建脚本（[ci-build-agent.mjs](../../scripts/packaging/ci-build-agent.mjs)，根命令 `npm run package:agent:ci`）**：
   - 仅依赖 Node 内置模块（兼容 Node 20/21/22+），不要求在仓库根跑 `npm install`；
   - 自动清理旧产物、下载/校验/解压离线 Windows Python、优先从 PyPI simple 索引提取静态 `uv` 二进制（失败再回退独立临时 `tools-venv`，绝不污染 `offline-python/Scripts`）；
   - 打包并产出对象存储三件套：**`dist/harness-agent-<version>-win32-x64.tgz`**、**`dist/harness-agent-<version>-win32-x64.tgz.sha256`** 与 **`dist/agent-manifest.json`**（清单版本与 `--npm-version` / `HARNESS_NPM_VERSION` 严格对齐；仅加 `--fixed-filename` 时回退旧固定名 `harness-agent-win32-x64.tgz`）。
4. **只读 `node_modules` 防污染与零 `config.toml` 启动**：
   - 启动器与 Creator 发现层统一使用 `-I -B -X utf8 -m harness_agent acp`（隔离宿主 Python、禁止写 `__pycache__`、强制 Windows UTF-8）；
   - 运行期模型配置完全由 Creator 从 `.agent-ui/creator/.env.local` 映射到 `HARNESS_*` 环境变量，终端用户无需装 Python、无需配 `~/.harness/config.toml`。

---

## 二、内网 AI 执行前先核查的 4 项前提

1. **Linux 构建引擎环境**：
   - Node.js `>= 20.0.0`（推荐直接沿用 `creator` 的 `Node.js 22.12` Linux 引擎）、`curl`、`tar`；
   - 宿主机可用 `python3`（任意 3.7+ 即可，用于运行 `apply_deepagents_patch.py --site-packages` 及回退安装 `uv`）；若构建机已有 `uv`，脚本会自动复用。
2. **离线 Windows x64 可重定位 Python 压缩包**：
   - 具备内网可访问的对象存储/制品库下载 URL 与预期 SHA-256（解压后根目录含 `python.exe` 与 `include/patchlevel.h` 或 `python312.dll`）。
   - 长期建议把该压缩包镜像到团队自己可控的通用制品库或自有对象存储目录。
3. **内网 PyPI 索引**：可拉取 `agent/uv.lock` 对应的 Windows x64 wheel（以及 `uv==0.11.1` 的宿主平台 wheel）。
4. **分发通道**：优先使用对象存储目录承载三件套（第六节）；仅在内网 npm 仓库放开单包体积上限（`>= 100 MB`）后，才启用第三节的 npm 发布备选通道。

---

## 三、模式 A（备选）：Linux 流水线跨平台打包并通过 npm 发布

### 3.1 发版前确认包名与版本
打开 [agent/package.json](../../agent/package.json)，确认 `"name"` 与 `"version"`：
- 发测试版：改为 `"0.2.0-beta.1"`（或通过流水线环境变量 `HARNESS_NPM_VERSION=0.2.0-beta.1` 临时覆盖）；
- 发正式版：改为 `"0.2.0"` / `"0.2.1"`。

### 3.2 Linux 流水线编译步骤配置（DevOps `devops build`）
平台选择 **Linux**，构建引擎选择 **Node.js 22.x**（与 `creator` 一致）：

```bash
devops build --tool=npm --lang-platform.name=node --lang-platform.version=22.12.0 \
--build.command="node -v && node --test scripts/packaging/package-agent.test.mjs && npm run package:agent:ci -- --target-platform win32 --target-arch x64 --python-archive-url <内网Python压缩包URL> --python-archive-sha256 <预期SHA256> --pypi-index <内网PyPI地址>" \
--build.dist=./dist
```

> 说明：
> - 上述参数也可以改用环境变量注入：`HARNESS_PYTHON_ARCHIVE_URL`、`HARNESS_PYTHON_ARCHIVE_SHA256`、`HARNESS_PYPI_INDEX`（或 `UV_DEFAULT_INDEX`）、`HARNESS_NPM_VERSION`、`HARNESS_UV_BIN`、`HARNESS_HOST_PYTHON`。
> - 仓库根**不需要**运行 `npm install`。
> - 编译完成后会在 `./dist` 输出带版本号的三件套：**`dist/harness-agent-<version>-win32-x64.tgz`**、**`dist/harness-agent-<version>-win32-x64.tgz.sha256`** 与 **`dist/agent-manifest.json`**（若需兼容旧固定文件名，可附加 `--fixed-filename`）。
> - **中间产物默认清理**：打包成功后脚本会删除 `release/` 与 `tmp/package/`，只留 `dist/` 下的交付物，避免流水线安全扫描把解包后的三方源码当作仓库源码误报。本地联调需要保留解包目录时，加 `HARNESS_KEEP_INTERMEDIATE=1`。
> - 制品内已自动剔除全部依赖自带的 `tests` 目录、未使用的 `langsmith/integrations/claude_agent_sdk` / `langgraph/cache/redis`，并将 `acp/task` 内部重命名为 `acp/_async_jobs` 以避免扫描组件名误判。

### 3.3 发布步骤配置（仅在 npm 体积上限放开后使用）
按发布 job 实际工作目录二选一（若平台未自动绑定发布源，再在末尾追加 `--registry <内网npm发布源地址>`）：

- **发布 job 工作目录即 `./dist`（artifact 目录）**：
  - Beta 通道：`npm publish harness-agent-win32-x64.tgz --tag beta`
  - 正式通道：`npm publish harness-agent-win32-x64.tgz`
- **发布 job 工作目录在仓库根**：
  - Beta 通道：`npm publish dist/harness-agent-win32-x64.tgz --tag beta`
  - 正式通道：`npm publish dist/harness-agent-win32-x64.tgz`

### 3.4 必须执行：Windows 真机冒烟门禁（Beta → 正式）
**因为 Linux 构建机无法执行 `python.exe`，Linux 编译阶段跳过本机 ACP 握手冒烟，改由静态 PE64 门禁把关；因此每次首次发版或升级 Python/依赖时，必须在一台 Windows x64 机器上完成真实握手验证：**

```powershell
# 1. 通过 Creator 的离线目录拉取（会写入 versions/<ver>-<sha8>/ 并更新 current.json），验证真实 ACP initialize 握手
#    （应返回含 protocolVersion 与 agentInfo 的 JSON 行）
$ptr = Get-Content "$env:LOCALAPPDATA\HarnessWorkbench\current.json" | ConvertFrom-Json
$kernelDir = Join-Path "$env:LOCALAPPDATA\HarnessWorkbench\versions" $ptr.dir
'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}' | & "$kernelDir\python\python.exe" -I -B -X utf8 -m harness_agent acp

# 2. 验证无 __pycache__ 写入
Get-ChildItem -Recurse -Directory -Filter __pycache__ "$kernelDir\python"
```

验收通过标准：
- 第 1 步返回合法 JSON-RPC 响应（无报错、无 `ImportError` / 缺 `pywintypes` / 缺 `VCRUNTIME140.dll`）；
- 第 2 步输出为空（`0` 个 `__pycache__`）；
- 确认通过后，按第六节将新版 `.tgz` 与 `agent-manifest.json` 顺序上传到对象存储固定目录即可（`0.2.x` 兼容更新无需改动或重发 Creator；仅当出现破坏性协议变更升至 `0.3.0` 时才需同步升级 `AgentUICreator/packages/creator/package.json` 的 `harnessAgent.versionRange`，详见 `AgentUICreator/docs/architecture/intranet-ai-acp-npm-release-guide.md`）。

---

## 四、模式 B（保留）：Windows x64 本机打包与本地免发包联调

在本地 Windows x64 开发机上验证打包或调试时，仍可直接执行本机模式（自动包含两轮真实隔离 ACP `initialize` 握手冒烟）：

```powershell
# 1. 运行打包与补丁单元测试
node --test scripts/packaging/package-agent.test.mjs

# 2. 本地打包（自动读 agent/package.json，也可传 --npm-version 0.2.0 覆盖）
$env:UV_DEFAULT_INDEX = "https://<内网PyPI地址>/simple"
npm run package:agent:ci -- --target-platform win32 --target-arch x64 --python-root D:\offline\cpython-3.12-windows-x64
```

- 仅做本地联调时停在这里即可，把 `dist/` 下的三件套通过 `pnpm fetch:agent --from-dir <dist目录>` 直接与 Creator 联调。

---

## 五、常见故障排查与安全红线

| 现象 | 原因 | 处理方式 |
| --- | --- | --- |
| Linux 构建报 `未找到可用的宿主机 Python 3` | Linux 镜像中 `python3` 不在默认 `PATH` | 通过 `--host-python /path/to/python3` 或环境变量 `HARNESS_HOST_PYTHON` 指定；若已预装静态 `uv` 同时传入 `--uv-bin` |
| `uv pip install --require-hashes` 报哈希不匹配或找不到 wheel | 内网 PyPI 缺少某个 `win_amd64` wheel 或镜像重新打包改写了哈希 | 核对 `--pypi-index` 是否指向完整内网 PyPI 聚合源，确认该包对应版本的 `win_amd64` wheel 与上游一致 |
| 静态门禁报 `混入了非 Windows 共享库` 或 `Python ABI 不匹配` | 目标 Python 版本与解包的 wheel 标签不一致，或传入了 Linux Python 目录 | 确认 `--python-archive-url` / `--python-root` 指向的是 Windows x64 CPython 3.12 资产，且未混用宿主目录 |
| Windows 真机冒烟报缺 `VCRUNTIME140.dll` | 所用 Python 压缩包未自带 VC++ 运行时 DLL | 在构建日志检查 `vcruntime140.dll=已自带/未检测到`，改用自带该 DLL 的 `python-build-standalone` 资产或随包补齐 |
| `npm publish` 报 `413 Request Entity Too Large` | 内网 npm 源前端反代（Nginx/网关）单包体积限制偏小 | 联系平台运维将发布路径上传上限调至 `>= 100 MB`；未提额前改走第六节的对象存储分发 |
| 升级内核版本后 Creator 未自动更新 | 清单版本号超出 `harnessAgent.versionRange`、上传时未覆盖 `agent-manifest.json`，或用户设置了 `HARNESS_AUTO_UPDATE=0` / `HARNESS_AGENT_DIR` / `CREATOR_ACP_EXECUTABLE` | 1) 确认 `agent-manifest.json` 已在固定目录覆盖成功且版本号在 `>=0.2.0-0 <0.3.0` 内；2) 确认未设本地覆盖环境变量；3) 执行 `pnpm fetch:agent` 查看具体拉取日志 |
| **安全红线** | — | 严禁将任何 API Key、npm Token、内网凭据、内网私有域名或个人本机绝对路径写入仓库源码、测试夹具或文档；绝不把 `agent` 加入根 `package.json` 的 `workspaces` |

---

## 六、模式 C（当前采用）：对象存储固定单目录分发 + Creator 自动后台升级

内网 npm 仓库对单包体积有硬上限（撞限时直接 `413`），而制品精简后仍有约 30 MB、解开约 97 MB。所以当前通道是：**打包 → 手工上传到对象存储固定单目录 → Creator 按 `agent-manifest.json` 自动拉取与后台预下载**。npm 仓库只承载体积很小的 `@za38.03/agent-ui-creator` 等包，不再承载内核。

### 6.1 打出来的三份文件

打包命令与第三、四节完全一致（`npm run package:agent:ci ...`），结束后 `dist/` 下应有三份互相配套的文件，缺一不可：

| 文件 | 用途 |
| --- | --- |
| `harness-agent-<version>-win32-x64.tgz` | 带版本号的不可变内核本体（npm tarball 格式，内含 `package/` 前缀目录） |
| `harness-agent-<version>-win32-x64.tgz.sha256` | 人工核对用的哈希文本 |
| `agent-manifest.json` | 机器可读入口清单：包名、版本、平台、指向带版本号 `.tgz` 的文件名、`sha256`、字节数 `size`、构建时间 |

清单内容由脚本按真实产物生成，示例：

```json
{
  "schemaVersion": 1,
  "name": "@za38.03/harness-agent-win32-x64",
  "version": "0.2.1",
  "platform": "win32",
  "arch": "x64",
  "file": "harness-agent-0.2.1-win32-x64.tgz",
  "sha256": "…64 位十六进制…",
  "size": 31009934,
  "builtAt": "2026-12-30T08:00:00.000Z"
}
```

### 6.2 固定单目录手工上传约定（先传包、再换清单）

所有版本统一手工上传到对象存储的**同一个固定文件夹**中，历史 `.tgz` 保留不删，只覆盖 `agent-manifest.json`：

```text
<固定对象存储目录>/
  agent-manifest.json                          # 唯一固定入口指针（最后覆盖）
  harness-agent-0.2.0-win32-x64.tgz            # 历史版本保留（供回滚/老客户端使用）
  harness-agent-0.2.0-win32-x64.tgz.sha256
  harness-agent-0.2.1-win32-x64.tgz            # 新版本（第一步先上传）
  harness-agent-0.2.1-win32-x64.tgz.sha256
```

**日常发新版操作（`0.2.0` → `0.2.1`，无需修改或重发 Creator）：**
1. 改 `agent/package.json` 的 `"version"`（或构建时传 `--npm-version`），跑 `npm run package:agent:ci ...`；
2. **先上传** `harness-agent-0.2.1-win32-x64.tgz`（及 `.sha256`）到固定目录，不要删除旧版 `.tgz`；
3. **再覆盖上传** `agent-manifest.json`（建议本地或归档保存一份上一版的 `agent-manifest.json` 备用）。

**紧急回滚操作（秒级，无需重新打包或重发 Creator）：**
- 直接把上一版的 `agent-manifest.json` 重新覆盖上传到固定目录即可。
- 只要旧版 `.tgz` 仍在目录中，客户端下次启动检测到 `version` 或 `sha256` 与本地 `current.json` 不同，会自动切回旧版（若用户本机 GC 缓存里还保留着上一版，甚至 **0 流量直接切 `current.json`**）。

**破坏性大版本升级（如协议变更升至 `0.3.0`）：**
- 老 Creator（`versionRange: ">=0.2.0-0 <0.3.0"`）看到 `0.3.0` 会拒绝安装，并继续用本机旧内核稳定运行，同时提示用户升级 `@za38.03/agent-ui-creator`；新 Creator 放开 `versionRange` 后即可无缝接入。

> 注意：对象存储目录需对内网匿名 GET（与 Python 资产同等待遇）；若存在缓存代理，建议对 `agent-manifest.json` 配置较短缓存（或无缓存），带版本号的 `.tgz` 可长期缓存。

### 6.3 Creator 侧只需一次性配置

1. 在 `AgentUICreator/packages/creator/package.json` 的 `harnessAgent` 字段配置兼容范围与固定清单地址（内网分支填一次即可，后续 `0.2.x` 升级不再修改）：

```json
"harnessAgent": {
  "versionRange": ">=0.2.0-0 <0.3.0",
  "manifestUrl": "https://<对象存储>/<固定目录>/agent-manifest.json"
}
```

2. 用户装包与日常升级体验：
   - **装包时**：`postinstall` 尽力拉取一次（失败只告警不阻断）；也支持手动执行 `pnpm fetch:agent`。
   - **启动 Creator 时（档位 B）**：
     - 本地无内核（例如装包时跳过了 `postinstall`）：启动时立刻自动拉取，并在首次对话前无缝等待完成；
     - 本地已有内核：立即启动（0 秒阻塞），后台 3 秒超时拉取 `agent-manifest.json` 检查变更；若有兼容新版本或新哈希，后台解压到独立目录 `versions/<version>-<sha前8位>/`，原子更新 `current.json`，自动 GC 保留最多 2 份历史目录，并在终端输出一行提示“下次重启 Creator 自动生效”。
3. 验证本机落点：

```powershell
Get-Content "$env:LOCALAPPDATA\HarnessWorkbench\current.json"
Get-ChildItem "$env:LOCALAPPDATA\HarnessWorkbench\versions"
```

### 6.4 语义与约束

- **兼容范围门禁**：`versionRange`（默认 `>=0.2.0-0 <0.3.0`）放行所有 `0.2.x` 正式版与预发布版（含 `0.2.0-beta.1`、`0.2.1-beta.1`），自动拦截 `0.1.x` 与 `0.3.0-alpha.1` / `0.3.0` 等破坏性版本；CLI 显式传 `--version <ver>` 时仍支持精确版本校验。
- **完整性与并发安全**：先比字节数再比 SHA-256，任一不符即拒绝；下载使用同版本文件锁防止双终端重复下载；先解压到 `.staging-*` 并写 `.installed-sha256`，再原子移入 `versions/<version>-<sha8>/` 并原子替换 `current.json`，失败绝不破坏当前可用内核。
- **自动 GC（默认 `keep = 2`）**：默认最多保留 2 份版本目录（当前 + 上一版，约 200 MB 上限），永远保护当前活跃进程目录，遇到 Windows 文件锁自动静默跳过并在下次启动再清理。
- **离线交付**：把三份文件拷给同事后执行 `pnpm fetch:agent -- --from-dir D:\share\harness-agent`，不发网络请求。
