# 内网 AI 执行指南：Linux 流水线跨平台打包并发布 Harness Agent Windows npm 包

本文档面向企业内网环境中的 AI 助手与发包维护者，说明如何在 **Linux 流水线**（如 `Node.js 22` 构建引擎）上跨平台组装出可直接给 **Windows x64** 终端运行的纯底层 Agent 内核 npm 包 `@za38.03/harness-agent-win32-x64`（同时保留 Windows 本机打包与真机冒烟方法），并发布到内网 npm 仓库供 `@za38.03/agent-ui-creator` 自动安装使用。

---

## 一、本仓库已完成的能力改造（无需重复开发）

1. **包名与版本统一真相：[agent/package.json](../../agent/package.json)**：
   - 显式声明 `"name": "@za38.03/harness-agent-win32-x64"` 与 `"version"`（不加入仓库根 `workspaces`，不触发桌面端 7 个 workspace 的 `check:boundaries` / `release:check` / `package-lock.json` 联动）。
   - 以后发 beta（如 `0.2.0-beta.1` → `0.2.0-beta.2`）或正式版（`0.2.0` → `0.2.1`），**直接改 `agent/package.json` 的 `"version"` 即可**，流水线配置一行不用改。
2. **Linux 跨平台打包 Windows x64 能力（[package-agent.mjs](../../scripts/packaging/package-agent.mjs) + [apply_deepagents_patch.py](../../agent/scripts/apply_deepagents_patch.py)）**：
   - `agent/uv.lock` 内全部 84 个第三方依赖均有预编译 Windows x64 wheel（`0` 个源码编译 sdist），因此 Linux 上无需编译，只需：
     1. 从内网 COS/制品库拉取 Windows 可重定位 CPython 压缩包并校验 SHA-256；
     2. 通过 `uv export --project agent --frozen --no-dev --no-emit-project` 导出带哈希依赖清单（自动排除 `anthropic` 等 3 个依赖，保留 `pywin32`/`colorama` 等 Windows 条件依赖）；
     3. 通过 `uv pip install --no-deps --require-hashes --only-binary :all: --python-platform x86_64-pc-windows-msvc --python-version 3.12 --target ...` 直接解包 Windows `.pyd`/`.dll`；
     4. 纯 Node 写入 `harness_agent` 本体与标准 `.dist-info`（不依赖 Linux 宿主机 Python 版本 >= 3.11）；
     5. 通过 `apply_deepagents_patch.py --site-packages <dir>` 在 Linux 上直接完成 DeepAgents 无 Anthropic 补丁与 SHA-256 校验；
     6. 执行**跨平台静态二进制门禁**（校验 `python.exe` 与所有 `.pyd`/`.dll` 为合法 Windows PE64 `0x8664`、ABI 标签与目标 Python 一致、`0` 个 `.so`/`.dylib`、`0` 个 `__pycache__`、`0` 个符号链接、`python/Scripts` 无 `uv.exe` 残留、DeepAgents 补丁标记存在）。
3. **统一 CI 构建脚本（[ci-build-agent.mjs](../../scripts/packaging/ci-build-agent.mjs)，根命令 `npm run package:agent:ci`）**：
   - 仅依赖 Node 内置模块（兼容 Node 20/21/22+），不要求在仓库根跑 `npm install`；
   - 自动清理旧产物、下载/校验/解压离线 Windows Python、在独立临时 `tools-venv` 装 `uv`（绝不污染 `offline-python/Scripts`）、打包并复制固定文件名 **`dist/harness-agent-win32-x64.tgz`** 供下游发布 job 稳定消费。
4. **只读 `node_modules` 防污染与零 `config.toml` 启动**：
   - 启动器与 Creator 发现层统一使用 `-I -B -X utf8 -m harness_agent acp`（隔离宿主 Python、禁止写 `__pycache__`、强制 Windows UTF-8）；
   - 运行期模型配置完全由 Creator 从 `.agent-ui/creator/.env.local` 映射到 `HARNESS_*` 环境变量，终端用户无需装 Python、无需配 `~/.harness/config.toml`。

---

## 二、内网 AI 执行前先核查的 4 项前提

1. **Linux 构建引擎环境**：
   - Node.js `>= 20.0.0`（推荐直接沿用 `creator` 的 `Node.js 22.12` Linux 引擎）、`curl`、`tar`；
   - 宿主机可用 `python3`（任意 3.7+ 即可，用于隔离装 `uv` 与运行 `apply_deepagents_patch.py --site-packages`）；若构建机已有 `uv`，脚本会自动复用。
2. **离线 Windows x64 可重定位 Python 压缩包**：
   - 具备内网可访问的 COS/制品库下载 URL 与预期 SHA-256（例如内网已验证的 `cpython-3.12.13-x86_64-pc-windows.tar.gz`，解压后根目录含 `python.exe` 与 `include/patchlevel.h` 或 `python312.dll`）。
   - 长期建议把该压缩包镜像到团队自己可控的 Artifactory Generic 仓或自有 COS 目录。
3. **内网 PyPI 索引**：可拉取 `agent/uv.lock` 对应的 Windows x64 wheel（以及 `uv==0.11.1` 的 Linux wheel）。
4. **内网 npm 仓库（发布步骤由平台默认托管凭据）**：确认支持上传约 35~45 MiB 单包（防前端反代 `413`），且推到 LOCAL 源后 VIRTUAL 源可正常查到。

---

## 三、模式 A（主推）：Linux 流水线跨平台打包 Windows x64 包

### 3.1 发版前确认包名与版本
打开 [agent/package.json](../../agent/package.json)，确认 `"name"` 与 `"version"`：
- 发测试版：改为 `"0.2.0-beta.1"`（或通过流水线环境变量 `HARNESS_NPM_VERSION=0.2.0-beta.1` 临时覆盖）；
- 发正式版：改为 `"0.2.0"` / `"0.2.1"`。

### 3.2 Linux 流水线编译步骤配置（DevOps `devops build`）
平台选择 **Linux**，构建引擎选择 **Node.js 22.x**（与 `creator` 一致）：

```bash
devops build --tool=npm --lang-platform.name=node --lang-platform.version=22.12.0 \
--build.command="node -v && node --test scripts/packaging/package-agent.test.mjs && npm run package:agent:ci -- --target-platform win32 --target-arch x64 --python-archive-url <内网COS_Python压缩包URL> --python-archive-sha256 <预期SHA256> --pypi-index <内网PyPI地址>" \
--build.dist=./dist
```

> 说明：
> - 上述参数也可以改用环境变量注入：`HARNESS_PYTHON_ARCHIVE_URL`、`HARNESS_PYTHON_ARCHIVE_SHA256`、`HARNESS_PYPI_INDEX`（或 `UV_DEFAULT_INDEX`）、`HARNESS_NPM_VERSION`、`HARNESS_UV_BIN`、`HARNESS_HOST_PYTHON`。
> - 仓库根**不需要**运行 `npm install`。
> - 编译完成后会在 `./dist` 输出固定文件名 **`dist/harness-agent-win32-x64.tgz`**（以及 `.sha256`）；`npm publish` 读取的是压缩包内部 `package/package.json` 的包名与版本号，**不依赖 `.tgz` 文件名**。
> - 如果内网仓库另有自定义的 `scripts/packaging/publish-agent.mjs` 门禁脚本，请为其补充 `--skip-registry-check` 参数后再接入编译步骤末尾，避免编译机因网络策略无法访问 npm 发布源而误杀构建。

### 3.3 发布步骤配置（沿用平台托管凭据，无 `&`、无 `\`、换版本不改命令）
按发布 job 实际工作目录二选一（若平台未自动绑定发布源，再在末尾追加 `--registry <内网npm发布源地址>`）：

- **发布 job 工作目录即 `./dist`（artifact 目录）**：
  - Beta 通道：`npm publish harness-agent-win32-x64.tgz --tag beta`
  - 正式通道：`npm publish harness-agent-win32-x64.tgz`
- **发布 job 工作目录在仓库根**：
  - Beta 通道：`npm publish dist/harness-agent-win32-x64.tgz --tag beta`
  - 正式通道：`npm publish dist/harness-agent-win32-x64.tgz`

### 3.4 必须执行：Windows 真机冒烟门禁（Beta → 正式）
**因为 Linux 构建机无法执行 `python.exe`，Linux 编译阶段跳过本机 ACP 握手冒烟，改由静态 PE64 门禁把关；因此每次首次发版或升级 Python/依赖时，必须先推 `--tag beta` 并在一台 Windows x64 机器上执行 10 秒真机验证，通过后再推正式版：**

```powershell
# 1. 确认 VIRTUAL 只读源已可见刚发布的 beta 包
npm view @za38.03/harness-agent-win32-x64@0.2.0-beta.1 version os cpu

# 2. 在独立临时目录安装该 beta 包（模拟终端用户，无需本机装 Python）
mkdir D:\tmp-harness-smoke
cd D:\tmp-harness-smoke
npm init -y
npm install @za38.03/harness-agent-win32-x64@0.2.0-beta.1

# 3. 验证真实 ACP initialize 握手（应返回含 protocolVersion 与 agentInfo 的 JSON 行）
'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}' | & .\node_modules\@za38.03\harness-agent-win32-x64\python\python.exe -I -B -X utf8 -m harness_agent acp

# 4. 验证无 __pycache__ 写入
Get-ChildItem -Recurse -Directory -Filter __pycache__ .\node_modules\@za38.03\harness-agent-win32-x64\python
```

验收通过标准：
- 第 3 步返回合法 JSON-RPC 响应（无报错、无 `ImportError` / 缺 `VCRUNTIME140.dll`）；
- 第 4 步输出为空（`0` 个 `__pycache__`）；
- 确认通过后，把 [agent/package.json](../../agent/package.json) 改为正式版本号（如 `0.2.0`），跑一次正式通道发布，再通知 `AgentUICreator` 侧刷新 `pnpm-lock.yaml` 并发布 `@za38.03/agent-ui-creator`（详见 `AgentUICreator/docs/architecture/intranet-ai-acp-npm-release-guide.md`）。

---

## 四、模式 B（保留）：Windows x64 本机打包与本地免发包联调

在本地 Windows x64 开发机上验证打包或调试时，仍可直接执行本机模式（自动包含两轮真实隔离 ACP `initialize` 握手冒烟）：

```powershell
# 1. 运行打包与补丁单元测试
node --test scripts/packaging/package-agent.test.mjs

# 2. 本地打包（自动读 agent/package.json，也可传 --npm-version 0.2.0-beta.1 覆盖）
$env:UV_DEFAULT_INDEX = "https://<内网PyPI地址>/simple"
npm run package:agent:ci -- --target-platform win32 --target-arch x64 --python-root D:\offline\cpython-3.12-windows-x64
```

- 仅做本地联调时停在这里即可（不执行 `npm publish`），把产出的 `dist\harness-agent-win32-x64.tgz` 或 `release\npm\harness-agent-win32-x64\` 按 `AgentUICreator/docs/architecture/intranet-ai-acp-npm-release-guide.md` 第二节直接与 Creator 联调。

---

## 五、常见故障排查与安全红线

| 现象 | 原因 | 处理方式 |
| --- | --- | --- |
| Linux 构建报 `未找到可用的宿主机 Python 3` | Linux 镜像中 `python3` 不在默认 `PATH` | 通过 `--host-python /path/to/python3` 或环境变量 `HARNESS_HOST_PYTHON` 指定；若已预装静态 `uv` 同时传入 `--uv-bin` |
| `uv pip install --require-hashes` 报哈希不匹配或找不到 wheel | 内网 PyPI 缺少某个 `win_amd64` wheel 或镜像重新打包改写了哈希 | 核对 `--pypi-index` 是否指向完整内网 `group-pypi`，确认该包对应版本的 `win_amd64` wheel 与上游一致 |
| 静态门禁报 `混入了非 Windows 共享库` 或 `Python ABI 不匹配` | 目标 Python 版本与解包的 wheel 标签不一致，或传入了 Linux Python 目录 | 确认 `--python-archive-url` / `--python-root` 指向的是 Windows x64 CPython 3.12 资产，且未混用宿主目录 |
| Windows 真机冒烟报缺 `VCRUNTIME140.dll` | 所用 COS Python 压缩包未自带 VC++ 运行时 DLL | 在构建日志检查 `vcruntime140.dll=已自带/未检测到`，改用自带该 DLL 的 `python-build-standalone` 资产或随包补齐 |
| `npm publish` 报 `413 Request Entity Too Large` | 内网 npm 源前端反代（Nginx/网关）单包体积限制偏小 | 联系平台运维将发布路径上传上限调至 `>= 100 MB` |
| 升级内核版本后 Creator 未拉到新版 | `AgentUICreator` 的 `optionalDependencies` 精确锁版 | 先在 `harness-code` 改 `agent/package.json` 发新版，再同步更新 `AgentUICreator/packages/creator/package.json` 与 `pnpm-lock.yaml` 并发布新版 Creator |
| **安全红线** | — | 严禁将任何 API Key、npm Token、内网凭据或个人本机绝对路径写入仓库源码、测试夹具或文档；绝不把 `agent` 加入根 `package.json` 的 `workspaces` |
