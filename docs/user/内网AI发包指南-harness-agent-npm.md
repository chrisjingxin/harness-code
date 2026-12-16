# 内网 AI 执行指南：打包并发布 Harness Agent 纯内核 npm 平台包（Windows x64）

本文档面向企业内网环境中的 AI 助手与发包维护者，说明如何将 `harness-code` 仓库中的**纯底层 Python Agent 内核**（不含 Electron 桌面端、不含 Web/Server）打包为 Windows x64 平台 npm 包 `@za38.03/harness-agent-win32-x64`，并发布到内网 npm 仓库供 `@za38.03/agent-ui-creator` 自动安装使用。

---

## 一、本仓库已完成的能力改造

以下能力已合并到当前分支，无需重复实现：

1. **离线打包与瘦身能力**（[package-agent.mjs](../../scripts/packaging/package-agent.mjs)）：
   - 支持 `--python-root <dir>`（或环境变量 `HARNESS_STANDALONE_PYTHON_ROOT`）：纯离线指定本地 `python-build-standalone` 根目录，避免内网打包机访问 GitHub。
   - 支持 `--trim`（开启 `--npm` 时默认开启）：自动裁剪头文件、Tcl/Tk、IDLE 与标准库 `test`，实测裁剪后单平台 npm `.tgz` 约 34~45 MiB。
   - 支持 `--npm` / `--npm-pack`（根脚本 `npm run package:agent:npm`）：自动生成声明 `"os": ["win32"]`、`"cpu": ["x64"]`、`"preferUnplugged": true` 及 `./bundle-manifest.json` 导出的可发布 npm 包目录。
   - 内置隔离 ACP `initialize` 握手冒烟校验（在 `PATH=""`、隔离 `HOME` 条件下真实验证解包可运行）。
2. **只读 `node_modules` 防污染保障**：
   - 生成的启动器 `bin/harness-agent.cmd`、`bin/harness-agent` 与冒烟均使用 `-I -B -X utf8 -m harness_agent` 启动：
     - `-I`：彻底隔离宿主机 Python 环境与用户 `site-packages`；
     - `-B`：强制禁止写入 `__pycache__/*.pyc`（避免破坏 pnpm 硬链接或只读 `node_modules`；注意在 CPython `-I` 模式下仅靠 `PYTHONDONTWRITEBYTECODE=1` 环境变量不会生效，必须带 `-B`）；
     - `-X utf8`：强制 Windows 下的 UTF-8 编码。
3. **无 `config.toml` 纯环境变量模型启动**（[config.py](../../agent/harness_agent/config/config.py)）：
   - `harness-agent` 原生支持在终端电脑没有 `~/.harness/config.toml` 时，直接通过 `HARNESS_BASE_URL`、`HARNESS_MODEL`、`HARNESS_API_KEY`、`HARNESS_API_KEY_ENV=HARNESS_API_KEY` 启动（由 Creator 从 `.agent-ui/creator/.env.local` 自动映射注入）。

---

## 二、内网 AI 执行前先核查的 4 项前提

在 Windows x64 构建机执行打包前，请先确认以下 4 项条件（不满足先向人工确认，不要擅自联网或跳过校验）：

1. **必须在 Windows x64 机器上打包**：`agent/uv.lock` 含有 `pydantic-core`、`orjson`、`tiktoken`、`tree-sitter`、`tree-sitter-bash`、`sqlite-vec`、`cryptography`、`regex` 等原生扩展，无法在 macOS/Linux 上交叉编译 Windows 包。
2. **已准备基础工具**：
   - Node.js（建议 `>= 20.0.0`）与 `npm`；
   - `uv`（已在 `PATH` 中可用）；
   - 可访问内网 PyPI 镜像源（用于解析 `agent/uv.lock` 对应的 Windows wheel）。
3. **已准备一份离线 Windows x64 独立 Python（`python-build-standalone` >= 3.11，推荐 3.12）**：
   - 解压目录内应直接包含 `python.exe`（或 `install\python.exe`），记为 `<PYTHON_ROOT>`。
   - 不要把宿主机普通安装的 `C:\Python312`（非 relocatable）当作独立运行包，除非确认其无外部路径依赖且能通过打包脚本自带的隔离 ACP 冒烟。
4. **内网 npm 仓库允许上传约 40~50 MiB 的单包 `.tgz`**，且当前机器已完成内网 npm 登录/凭据配置。

---

## 三、标准执行步骤（Windows PowerShell）

```powershell
# 1. 进入 harness-code 仓库根目录，确认当前版本与工作区状态
git status --short --branch
Get-Content VERSION
# 默认版本应与 AgentUICreator 中 optionalDependencies 声明一致（当前为 0.2.0）

# 2. 先运行打包辅助单测，确认脚本健康
node --test scripts/packaging/package-agent.test.mjs

# 3. 配置内网 PyPI 镜像（如 uv 全局配置已设好可省略）
$env:UV_DEFAULT_INDEX = "https://<内网PyPI地址>/simple"
# 若本地 uv 缓存已齐全且完全断网，可追加：$env:UV_OFFLINE = "1"

# 4. 打包 Windows x64 纯内核 npm 平台包（同时产出 .tgz 核验体积并跑真实 ACP 握手冒烟）
npm run package:agent:npm -- --python-root D:\offline\cpython-3.12-windows-x64 --npm-pack

# 5. 检查产出结构与体积
Get-ChildItem release\npm\harness-agent-win32-x64
Get-Content release\npm\harness-agent-win32-x64\package.json
Get-ChildItem release\agent\*.tgz
```

### 预期核验点（全部满足才可发布）
- 控制台输出 `[package-agent] ACP 隔离冒烟通过。`
- `release\npm\harness-agent-win32-x64\package.json` 中：
  - `"name": "@za38.03/harness-agent-win32-x64"`
  - `"version": "0.2.0"`（或你本次通过 `--npm-version` 指定的版本）
  - `"os": ["win32"]`、`"cpu": ["x64"]`
- `release\npm\harness-agent-win32-x64\python\python.exe` 与 `bundle-manifest.json` 存在，且 `python\` 下无 `__pycache__` 目录。
- `release\agent\za38.03-harness-agent-win32-x64-0.2.0.tgz` 体积正常（通常约 35~45 MiB）。

### 6. 发布到内网 npm 源

```powershell
cd release\npm\harness-agent-win32-x64
npm publish --registry https://<内网npm源地址>
```

> 发布完成后，请通知 `AgentUICreator` 侧执行其内网发包指南（更新锁文件、`pnpm build:package` 并发布 `@za38.03/agent-ui-creator`）。

---

## 四、常见故障排查

| 现象 | 原因 | 处理方式 |
| --- | --- | --- |
| `uv python install` 报网络错误 | 未传 `--python-root`，脚本尝试访问 GitHub 下载独立 Python | 提前放置离线 `python-build-standalone` 解压目录，通过 `--python-root <dir>` 或 `$env:HARNESS_STANDALONE_PYTHON_ROOT` 指定 |
| `uv sync` 报某个 wheel 找不到 | 内网 PyPI 缺少 `agent/uv.lock` 锁定的对应 Windows wheel | 核对 `$env:UV_DEFAULT_INDEX` 是否指向完整内网源，或提前补齐缺失 wheel 到内网仓库 |
| `npm publish` 报 `413 Request Entity Too Large` | 内网 npm 源或其前端 Nginx 限制了单包上传体积 | 联系运维调大上传限制（建议 `>= 100m`），或改用 `package:agent` 产出 `.zip` 走静态制品库方案 |
| 升级 Agent 内核版本后 Creator 未拉到新版 | `AgentUICreator` 侧 `optionalDependencies` 使用精确锁版 | 先以新版本号发布 `@za38.03/harness-agent-win32-x64@<新版本>`，再同步修改 `AgentUICreator/packages/creator/package.json` 并重新锁包发版 |
| 严禁事项 | — | 切勿将内网 API Key、个人凭据、内网私有 Token 或本机绝对路径写入仓库源码、测试夹具或文档 |
