#!/usr/bin/env node
/**
 * 【功能定义】可重定位 Harness Python Agent 打包脚本：
 * 1. 基于 `uv` 托管的独立 Python（`python-build-standalone`）或离线指定的 `--python-root` 与锁文件 `agent/uv.lock`，
 *    在临时虚拟环境中执行冻结、非可编辑安装（`--frozen --no-dev --no-editable`）。
 * 2. 对安装后的 `deepagents` 应用并校验 Harness 无 Anthropic 补丁。
 * 3. 组装不依赖原仓库和宿主 Python 的独立运行包（`<stageDir>/{python,bin,bundle-manifest.json}`），
 *    清理 `__pycache__`、可选裁剪无关 GUI/开发文件、检查 `.pth` 无逃逸路径、执行真实 ACP `initialize` 冒烟，
 *    并可输出 `.zip`/`.tar.gz` 压缩包或按平台拆分的 npm 包目录（如 `@za38.03/harness-agent-win32-x64`）。
 *
 * 【协作边界】同时服务于 Electron 一体包（`extraResources/harness-agent`）、Web 内网一键安装包与 Creator npm 平台子包。
 */
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

export function parseArgs(argv) {
  const opts = {
    outDir: resolve(REPO_ROOT, "release/agent"),
    stageDir: "",
    pythonVersion: "",
    pythonRoot: process.env.HARNESS_STANDALONE_PYTHON_ROOT?.trim()
      ? resolve(process.env.HARNESS_STANDALONE_PYTHON_ROOT.trim())
      : "",
    trim: false,
    npm: false,
    npmOutDir: "",
    npmScope: "@za38.03",
    npmName: "",
    npmVersion: "",
    npmPack: false,
    noArchive: false,
    noSmoke: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "--no-archive") opts.noArchive = true
    else if (token === "--no-smoke") opts.noSmoke = true
    else if (token === "--trim") opts.trim = true
    else if (token === "--npm") opts.npm = true
    else if (token === "--npm-pack") { opts.npm = true; opts.npmPack = true }
    else if (token === "--out-dir" && argv[i + 1]) opts.outDir = resolve(argv[++i])
    else if (token.startsWith("--out-dir=")) opts.outDir = resolve(token.slice(10))
    else if (token === "--stage-dir" && argv[i + 1]) opts.stageDir = resolve(argv[++i])
    else if (token.startsWith("--stage-dir=")) opts.stageDir = resolve(token.slice(12))
    else if (token === "--python" && argv[i + 1]) opts.pythonVersion = argv[++i]
    else if (token.startsWith("--python=")) opts.pythonVersion = token.slice(9)
    else if (token === "--python-root" && argv[i + 1]) opts.pythonRoot = resolve(argv[++i])
    else if (token.startsWith("--python-root=")) opts.pythonRoot = resolve(token.slice(14))
    else if (token === "--npm-out-dir" && argv[i + 1]) { opts.npm = true; opts.npmOutDir = resolve(argv[++i]) }
    else if (token.startsWith("--npm-out-dir=")) { opts.npm = true; opts.npmOutDir = resolve(token.slice(14)) }
    else if (token === "--npm-scope" && argv[i + 1]) opts.npmScope = argv[++i]
    else if (token.startsWith("--npm-scope=")) opts.npmScope = token.slice(12)
    else if (token === "--npm-name" && argv[i + 1]) opts.npmName = argv[++i]
    else if (token.startsWith("--npm-name=")) opts.npmName = token.slice(11)
    else if (token === "--npm-version" && argv[i + 1]) opts.npmVersion = argv[++i]
    else if (token.startsWith("--npm-version=")) opts.npmVersion = token.slice(14)
    else if (token === "--help" || token === "-h") {
      console.log(`用法: node scripts/packaging/package-agent.mjs [选项]
  --out-dir <dir>       压缩包输出目录（默认 release/agent）
  --stage-dir <dir>     展开产物目录（默认 tmp/package/harness-agent-<platform>-<arch>）
  --python <ver>        指定 Python 版本（默认复用 agent/.venv 或 uv 托管 >=3.11 Python）
  --python-root <dir>   离线指定本地独立 Python 根目录（亦可用环境变量 HARNESS_STANDALONE_PYTHON_ROOT）
  --trim                裁剪头文件/GUI/测试套件等无用文件以减小体积（启用 --npm 时默认开启）
  --npm                 输出可直接 npm publish 的平台包目录（默认 release/npm/harness-agent-<platform>-<arch>）
  --npm-out-dir <dir>   自定义 npm 平台包输出目录（隐含 --npm）
  --npm-scope <scope>   npm 作用域前缀（默认 @za38.03，传空字符串可去掉作用域）
  --npm-name <name>     覆盖生成的 npm 包名（默认 <scope>/harness-agent-<platform>-<arch>）
  --npm-version <ver>   覆盖生成的 npm 包版本（默认读取仓库 VERSION）
  --npm-pack            额外执行 npm pack 并在 --out-dir 生成 .tgz 与 .sha256（隐含 --npm）
  --no-archive          仅生成展开目录/npm 目录，不打 .zip/.tar.gz 压缩包
  --no-smoke            跳过打包后 ACP initialize 冒烟测试`)
      process.exit(0)
    }
  }
  return opts
}

function readRepoVersion() {
  return readFileSync(join(REPO_ROOT, "VERSION"), "utf8").trim()
}

function detectPreferredPythonSpec(explicitSpec) {
  if (explicitSpec?.trim()) return explicitSpec.trim()
  const cfgPath = join(REPO_ROOT, "agent", ".venv", "pyvenv.cfg")
  if (existsSync(cfgPath)) {
    const text = readFileSync(cfgPath, "utf8")
    const match = /^version_info\s*=\s*(\d+\.\d+)/m.exec(text)
    if (match?.[1]) return match[1]
  }
  return ">=3.11"
}

export function findPythonInRoot(pythonRoot, platform = process.platform) {
  const resolvedRoot = resolve(pythonRoot)
  if (!existsSync(resolvedRoot)) {
    throw new Error(`指定的离线 Python 根目录不存在：${resolvedRoot}`)
  }
  const candidates = platform === "win32"
    ? [join(resolvedRoot, "python.exe"), join(resolvedRoot, "install", "python.exe")]
    : [
      join(resolvedRoot, "bin", "python3"),
      join(resolvedRoot, "bin", "python"),
      join(resolvedRoot, "install", "bin", "python3"),
      join(resolvedRoot, "install", "bin", "python"),
    ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`在指定的 --python-root 中未找到 Python 解释器：${resolvedRoot}`)
}

function findManagedStandalonePython(spec) {
  try {
    const out = execFileSync("uv", ["python", "find", "--managed-python", spec], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim()
    if (out && existsSync(out)) return out
  } catch {
    // 若本地尚未下载对应版本，回落到主动安装。
  }

  const installTarget = spec === ">=3.11" ? "3.12" : spec
  console.log(`[package-agent] 未发现已安装的 uv 托管 Python (${spec})，尝试拉取 ${installTarget}...`)
  execFileSync("uv", ["python", "install", installTarget], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  })
  const installed = execFileSync("uv", ["python", "find", "--managed-python", installTarget], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim()
  if (!installed || !existsSync(installed)) {
    throw new Error(`无法定位 uv 托管的独立 Python（规格：${spec}）。`)
  }
  return installed
}

function inspectPython(pythonExe) {
  const out = execFileSync(
    pythonExe,
    [
      "-c",
      "import json, sys, sysconfig; print(json.dumps({'prefix': sys.prefix, 'purelib': sysconfig.get_paths()['purelib'], 'platlib': sysconfig.get_paths()['platlib'], 'version': '.'.join(map(str, sys.version_info[:3]))}))",
    ],
    { encoding: "utf8" },
  ).trim()
  return JSON.parse(out)
}

function stripBytecodeCaches(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      if (entry.name === "__pycache__") {
        rmSync(fullPath, { recursive: true, force: true })
      } else {
        stripBytecodeCaches(fullPath)
      }
    } else if (entry.name.endsWith(".pyc") || entry.name.endsWith(".pyo")) {
      rmSync(fullPath, { force: true })
    }
  }
}

/**
 * 裁剪独立 Python 运行时中 Agent 永不使用的头文件、GUI（Tcl/Tk/IDLE）与标准库测试套件，
 * 降低 npm 平台包体积与解压文件数；裁剪后仍由 ACP initialize 冒烟做真实验证。
 */
export function trimStandalonePython(stagedPythonRoot, platform = process.platform) {
  const isWin = platform === "win32"
  for (const rel of ["include", "share", "BUILD", "Doc", "Tools", "tcl"]) {
    rmSync(join(stagedPythonRoot, rel), { recursive: true, force: true })
  }

  const stdlibCandidates = []
  if (isWin) {
    stdlibCandidates.push(join(stagedPythonRoot, "Lib"))
    const dllsDir = join(stagedPythonRoot, "DLLs")
    if (existsSync(dllsDir)) {
      for (const entry of readdirSync(dllsDir)) {
        if (/^(?:tcl|tk|zlib_?tk|_tkinter)/i.test(entry)) {
          rmSync(join(dllsDir, entry), { force: true })
        }
      }
    }
  } else {
    const libDir = join(stagedPythonRoot, "lib")
    if (existsSync(libDir)) {
      for (const entry of readdirSync(libDir, { withFileTypes: true })) {
        const fullPath = join(libDir, entry.name)
        if (/^(?:pkgconfig|tcl|tk|itcl|tdbc|thread)/i.test(entry.name)
          || /^lib(?:tcl|tk).*\.(?:dylib|so(?:\..*)?)$/i.test(entry.name)
          || /^libpython.*\.a$/i.test(entry.name)) {
          rmSync(fullPath, { recursive: true, force: true })
          continue
        }
        if (entry.isDirectory() && /^python\d+\.\d+$/.test(entry.name)) {
          stdlibCandidates.push(fullPath)
        }
      }
    }
  }

  for (const stdlib of stdlibCandidates) {
    if (!existsSync(stdlib)) continue
    for (const unused of ["test", "idlelib", "tkinter", "turtledemo", "ensurepip"]) {
      rmSync(join(stdlib, unused), { recursive: true, force: true })
    }
  }
}

/**
 * npm tarball 默认会丢弃或拒绝符号链接；在 POSIX 平台生成 npm 包目录时，
 * 清理多余 CLI 软链并将 `python/bin/python3` 实体化，保证解包后可直接执行且不重复拷贝解释器。
 */
export function materializePosixNpmBinaries(stagedPythonRoot) {
  const binDir = join(stagedPythonRoot, "bin")
  if (!existsSync(binDir)) return
  const python3Path = join(binDir, "python3")
  if (existsSync(python3Path) && lstatSync(python3Path).isSymbolicLink()) {
    const targetPath = realpathSync(python3Path)
    rmSync(python3Path, { force: true })
    if (dirname(targetPath) === realpathSync(binDir)) {
      renameSync(targetPath, python3Path)
    } else {
      cpSync(targetPath, python3Path, { force: true })
    }
    chmodSync(python3Path, 0o755)
  }
  for (const entry of readdirSync(binDir, { withFileTypes: true })) {
    const fullPath = join(binDir, entry.name)
    if (entry.isSymbolicLink() || /^(?:2to3|idle3|pydoc3|python3(?:\.\d+)?-config)/.test(entry.name)) {
      rmSync(fullPath, { force: true })
    }
  }
}

export function buildNpmPackageManifest({ platform, arch, version, scope = "@za38.03", name = "" }) {
  const trimmedScope = scope.trim().replace(/\/+$/, "")
  const pkgName = name.trim() || (trimmedScope
    ? `${trimmedScope}/harness-agent-${platform}-${arch}`
    : `harness-agent-${platform}-${arch}`)
  return {
    name: pkgName,
    version,
    description: `Standalone Harness Agent ACP runtime for ${platform}-${arch} (bundled Python, zero host Python required)`,
    license: "UNLICENSED",
    private: false,
    os: [platform],
    cpu: [arch],
    preferUnplugged: true,
    main: "./bundle-manifest.json",
    exports: {
      "./bundle-manifest.json": "./bundle-manifest.json",
      "./package.json": "./package.json",
    },
    files: [
      "bundle-manifest.json",
      "python/**",
      "bin/**",
    ],
    engines: {
      node: ">=20.0.0",
    },
  }
}

export function writeNpmPackageFiles(npmOutDir, manifest) {
  writeFileSync(join(npmOutDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
  writeFileSync(
    join(npmOutDir, "README.md"),
    `# ${manifest.name}\n\nStandalone Harness Agent ACP runtime bundle for \`${manifest.os[0]}-${manifest.cpu[0]}\`.\nContains an isolated Python runtime and frozen \`harness_agent\` dependencies; no host Python installation is required.\n`,
    "utf8",
  )
}

function copySitePackagesClean(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true })
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === "__pycache__" || entry.name.endsWith(".pyc") || entry.name.endsWith(".pyo")) continue
    // 跳过虚拟环境自带或指向绝对路径的 .pth，避免把外部/仓库路径带入制品。
    if (entry.name.endsWith(".pth")) continue
    const srcPath = join(srcDir, entry.name)
    const dstPath = join(dstDir, entry.name)
    cpSync(srcPath, dstPath, {
      recursive: true,
      force: true,
      dereference: true,
      filter: p => {
        const name = basename(p)
        return name !== "__pycache__" && !name.endsWith(".pyc") && !name.endsWith(".pyo")
      },
    })
  }
}

function assertCleanRelocatableBundle(stageDir, targetSitePackages) {
  const required = [
    join(targetSitePackages, "harness_agent", "__main__.py"),
    join(targetSitePackages, "harness_agent", "diagnostic_log", "diagnostic_log_v1.json"),
    join(targetSitePackages, "harness_agent", "protocol", "protocol_v3.json"),
    join(targetSitePackages, "harness_agent", "skills", "builtin", "manifest.json"),
  ]
  for (const file of required) {
    if (!existsSync(file)) {
      throw new Error(`可重定位运行包缺少必要文件：${file}`)
    }
  }
  for (const entry of readdirSync(targetSitePackages, { withFileTypes: true })) {
    if (!entry.name.endsWith(".pth")) continue
    const content = readFileSync(join(targetSitePackages, entry.name), "utf8")
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || line.startsWith("#") || line.startsWith("import ")) continue
      if (isAbsolute(line) || line.includes(REPO_ROOT)) {
        throw new Error(`发现包含外部路径的 .pth 文件 (${entry.name}): ${line}`)
      }
    }
  }
  const bundledPython = process.platform === "win32"
    ? join(stageDir, "python", "python.exe")
    : join(stageDir, "python", "bin", "python3")
  if (!existsSync(bundledPython)) {
    throw new Error(`未找到打包后的 Python 解释器：${bundledPython}`)
  }
}

export function writeLaunchers(stageDir, meta, platform = process.platform) {
  const binDir = join(stageDir, "bin")
  mkdirSync(binDir, { recursive: true })

  const posixLauncher = join(binDir, "harness-agent")
  writeFileSync(
    posixLauncher,
    `#!/bin/sh
set -eu
_saved_path="\${PATH:-}"
PATH="\${_saved_path:+\${_saved_path}:}/usr/bin:/bin"
_self="$0"
while [ -L "$_self" ] && command -v readlink >/dev/null 2>&1; do
  _target="$(readlink "$_self" 2>/dev/null || true)"
  [ -n "$_target" ] || break
  case "$_target" in
    /*) _self="$_target" ;;
    */*) _self="\${_self%/*}/$_target" ;;
    *) _self="./$_target" ;;
  esac
done
case "$_self" in
  */*) _bin_dir="\${_self%/*}" ;;
  *) _bin_dir="." ;;
esac
DIR="$(CDPATH= cd -- "$_bin_dir/.." && pwd)"
export PATH="$_saved_path"
export PYTHONNOUSERSITE=1
export PYTHONUTF8=1
export PYTHONDONTWRITEBYTECODE=1
exec "$DIR/python/bin/python3" -I -B -X utf8 -m harness_agent "$@"
`,
    "utf8",
  )
  if (platform !== "win32") chmodSync(posixLauncher, 0o755)

  const winLauncher = join(binDir, "harness-agent.cmd")
  writeFileSync(
    winLauncher,
    `@echo off\r\nsetlocal\r\nset "DIR=%~dp0.."\r\nset "PYTHONNOUSERSITE=1"\r\nset "PYTHONUTF8=1"\r\nset "PYTHONDONTWRITEBYTECODE=1"\r\n"%DIR%\\python\\python.exe" -I -B -X utf8 -m harness_agent %*\r\n`,
    "utf8",
  )

  writeFileSync(join(stageDir, "bundle-manifest.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8")
}

function readEnvInsensitive(env, targetName) {
  if (!env) return undefined
  if (env[targetName]) return env[targetName]
  const upper = targetName.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value) return value
  }
  return undefined
}

/**
 * 构造隔离的 ACP 冒烟环境变量：
 * 清空 PATH 并把 HOME、临时目录与 Windows AppData 全部收口到临时目录，
 * 避免冒烟读写宿主机用户配置或在非管理员 Windows 机器上因系统 Temp 不可写而失败。
 */
export function buildSmokeEnv({
  homeDir,
  scratchDir,
  platform = process.platform,
  parentEnv = process.env,
  envOverrides = {},
}) {
  const cleanEnv = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    PATH: "",
  }
  if (platform === "win32") {
    cleanEnv.TEMP = scratchDir
    cleanEnv.TMP = scratchDir
    cleanEnv.LOCALAPPDATA = homeDir
    cleanEnv.APPDATA = homeDir
    for (const key of ["SystemRoot", "SystemDrive", "PATHEXT"]) {
      const value = readEnvInsensitive(parentEnv, key)
      if (value) cleanEnv[key] = value
    }
  } else {
    cleanEnv.TMPDIR = scratchDir
  }
  return {
    ...cleanEnv,
    ...envOverrides,
  }
}

/**
 * 解析 `npm pack --json` 的实际调用方式：
 * 仅当 `npm_execpath` 明确指向 `npm-cli.js` 时通过当前 Node 直接执行（规避 Windows `cmd.exe` 传参问题）；
 * 若用户经由 `pnpm` / `yarn` 触发或直接 `node` 运行，则回落到 `npm.cmd` / `npm`，避免误调不兼容的 pack CLI。
 */
export function resolveNpmPackInvocation({
  platform = process.platform,
  execPath = process.execPath,
  env = process.env,
  exists = existsSync,
} = {}) {
  const npmExecPath = env?.npm_execpath
  const fileName = typeof npmExecPath === "string" ? (npmExecPath.split(/[\\/]/).pop() ?? "") : ""
  if (npmExecPath && /^npm-cli\.[cm]?js$/i.test(fileName) && exists(npmExecPath)) {
    return {
      command: execPath,
      args: [npmExecPath, "pack", "--json"],
      shell: false,
    }
  }
  const isWin = platform === "win32"
  return {
    command: isWin ? "npm.cmd" : "npm",
    args: ["pack", "--json"],
    shell: isWin,
  }
}

export async function runAcpSmoke(executable, args, envOverrides = {}, options = {}) {
  const scratch = mkdtempSync(join(tmpdir(), "wb-agent-smoke-"))
  const homeDir = join(scratch, "home")
  const workspaceDir = join(scratch, "workspace")
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })

  const cleanEnv = buildSmokeEnv({ homeDir, scratchDir: scratch, envOverrides })
  const timeoutMs = options.timeoutMs ?? 30_000
  const forceKillDelayMs = options.forceKillDelayMs ?? 500

  try {
    await new Promise((resolveSmoke, rejectSmoke) => {
      const child = spawn(executable, args, {
        cwd: workspaceDir,
        env: cleanEnv,
        stdio: ["pipe", "pipe", "pipe"],
      })
      let stdoutBuf = ""
      let stderrBuf = ""
      let settled = false

      // 必须先等子进程彻底退出释放 workspaceDir 句柄，再返回清理临时目录；
      // 否则 Windows 上删除仍被进程占用的 cwd 会直接抛 EBUSY。
      const terminateChild = () => new Promise((resolveExit) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolveExit()
          return
        }
        let done = false
        const onDone = () => {
          if (done) return
          done = true
          clearTimeout(forceKillTimer)
          clearTimeout(giveUpTimer)
          resolveExit()
        }
        child.once("close", onDone)
        child.once("error", onDone)
        try { child.stdin?.end() } catch { /* ignore */ }
        try { child.kill("SIGTERM") } catch { /* ignore */ }
        const forceKillTimer = setTimeout(() => {
          try {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
          } catch { /* ignore */ }
        }, forceKillDelayMs)
        forceKillTimer.unref()
        const giveUpTimer = setTimeout(onDone, 3_000)
        giveUpTimer.unref()
      })

      const finish = (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        void terminateChild().finally(() => {
          if (err) rejectSmoke(err)
          else resolveSmoke()
        })
      }

      const timer = setTimeout(() => {
        finish(new Error(`Agent ACP 冒烟超时 (${Math.round(timeoutMs / 1000)}s)。stderr: ${stderrBuf}`))
      }, timeoutMs)

      child.on("error", err => finish(err))
      child.stderr.on("data", chunk => { stderrBuf += chunk.toString("utf8") })
      child.stdout.on("data", chunk => {
        stdoutBuf += chunk.toString("utf8")
        const lines = stdoutBuf.split(/\r?\n/)
        stdoutBuf = lines.pop() ?? ""
        for (const raw of lines) {
          const trimmed = raw.trim()
          if (!trimmed) continue
          let parsed
          try {
            parsed = JSON.parse(trimmed)
          } catch {
            finish(new Error(`Agent stdout 输出非 JSON 行：${trimmed}`))
            return
          }
          if (parsed.id === 1) {
            if (parsed.error) {
              finish(new Error(`Agent initialize 返回错误：${JSON.stringify(parsed.error)}`))
              return
            }
            if (!parsed.result) {
              finish(new Error(`Agent initialize 缺少 result：${trimmed}`))
              return
            }
            finish()
            return
          }
        }
      })
      child.on("exit", (code) => {
        if (settled) return
        if (code !== null && code !== 0) {
          finish(new Error(`Agent 进程异常退出 (${code})。stderr: ${stderrBuf}`))
        }
      })

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: 1, clientCapabilities: {} },
        })}\n`,
      )
    })
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}

export function writeSha256File(filePath) {
  const hash = createHash("sha256").update(readFileSync(filePath)).digest("hex")
  const shaPath = `${filePath}.sha256`
  writeFileSync(shaPath, `${hash}  ${basename(filePath)}\n`, "utf8")
  return { hash, shaPath }
}

export function createArchiveFromDir(sourceDir, archivePath) {
  mkdirSync(dirname(archivePath), { recursive: true })
  rmSync(archivePath, { force: true })
  if (archivePath.endsWith(".zip")) {
    if (process.platform === "win32") {
      execFileSync(
        "powershell.exe",
        ["-NoProfile", "-Command", `Compress-Archive -Path '${join(sourceDir, "*")}' -DestinationPath '${archivePath}' -Force`],
        { stdio: "inherit" },
      )
    } else {
      execFileSync("zip", ["-qr", archivePath, "."], { cwd: sourceDir, stdio: "inherit" })
    }
  } else {
    execFileSync("tar", ["-czf", archivePath, "-C", sourceDir, "."], { stdio: "inherit" })
  }
  return writeSha256File(archivePath)
}

export async function packageAgent(rawOptions = {}) {
  const version = rawOptions.npmVersion?.trim() || readRepoVersion()
  const platform = process.platform
  const arch = process.arch
  const enableNpm = Boolean(rawOptions.npm || rawOptions.npmOutDir || rawOptions.npmPack)
  const npmOutDir = enableNpm
    ? resolve(rawOptions.npmOutDir || join(REPO_ROOT, "release", "npm", `harness-agent-${platform}-${arch}`))
    : ""
  const shouldTrim = Boolean(rawOptions.trim || enableNpm)
  const stageDir = resolve(
    rawOptions.stageDir || join(REPO_ROOT, "tmp", "package", `harness-agent-${platform}-${arch}`),
  )
  const outDir = resolve(rawOptions.outDir || join(REPO_ROOT, "release", "agent"))
  const standalonePython = rawOptions.pythonRoot?.trim()
    ? findPythonInRoot(rawOptions.pythonRoot.trim(), platform)
    : findManagedStandalonePython(detectPreferredPythonSpec(rawOptions.pythonVersion))
  const standaloneInfo = inspectPython(standalonePython)
  const [pyMajor, pyMinor] = standaloneInfo.version.split(".").map(Number)
  if (pyMajor < 3 || (pyMajor === 3 && pyMinor < 11)) {
    throw new Error(`Harness Agent 需要 Python >= 3.11，当前为 ${standaloneInfo.version} (${standalonePython})`)
  }
  const pythonRoot = realpathSync(standaloneInfo.prefix)

  console.log(`[package-agent] 使用独立 Python ${standaloneInfo.version}: ${pythonRoot}`)

  const tmpRoot = mkdtempSync(join(tmpdir(), "wb-agent-build-"))
  const tmpVenv = join(tmpRoot, "venv")
  try {
    console.log(`[package-agent] 在隔离虚拟环境中冻结同步 agent 依赖...`)
    execFileSync(
      "uv",
      ["sync", "--project", "agent", "--frozen", "--no-dev", "--no-editable", "--python", standalonePython],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, UV_PROJECT_ENVIRONMENT: tmpVenv },
        stdio: "inherit",
      },
    )

    const isWin = platform === "win32"
    const venvPython = join(tmpVenv, isWin ? "Scripts" : "bin", isWin ? "python.exe" : "python")
    if (!existsSync(venvPython)) {
      throw new Error(`未找到临时虚拟环境 Python：${venvPython}`)
    }

    console.log(`[package-agent] 应用并校验 DeepAgents 无 Anthropic 补丁...`)
    execFileSync(
      venvPython,
      [join(REPO_ROOT, "agent", "scripts", "apply_deepagents_patch.py"), "--python", venvPython],
      { cwd: REPO_ROOT, stdio: "inherit" },
    )

    const venvInfo = inspectPython(venvPython)
    const relPurelib = relative(pythonRoot, realpathSync(standaloneInfo.purelib))
    const relPlatlib = relative(pythonRoot, realpathSync(standaloneInfo.platlib))

    rmSync(stageDir, { recursive: true, force: true })
    mkdirSync(stageDir, { recursive: true })
    const stagedPythonRoot = join(stageDir, "python")
    cpSync(pythonRoot, stagedPythonRoot, { recursive: true, verbatimSymlinks: true })

    const targetPurelib = join(stagedPythonRoot, relPurelib)
    const targetPlatlib = join(stagedPythonRoot, relPlatlib)
    copySitePackagesClean(venvInfo.purelib, targetPurelib)
    if (resolve(venvInfo.platlib) !== resolve(venvInfo.purelib)) {
      copySitePackagesClean(venvInfo.platlib, targetPlatlib)
    }

    if (shouldTrim) {
      console.log(`[package-agent] 裁剪头文件、Tcl/Tk、IDLE 与标准库测试套件...`)
      trimStandalonePython(stagedPythonRoot, platform)
    }
    stripBytecodeCaches(stagedPythonRoot)
    assertCleanRelocatableBundle(stageDir, targetPurelib)

    const manifest = {
      name: "harness-agent",
      version,
      platform,
      arch,
      pythonVersion: standaloneInfo.version,
      builtAt: new Date().toISOString(),
    }
    writeLaunchers(stageDir, manifest, platform)

    if (!rawOptions.noSmoke) {
      console.log(`[package-agent] 验证可重定位包在 PATH='' 与隔离 HOME 下的 ACP initialize 握手...`)
      const smokePython = isWin
        ? join(stageDir, "python", "python.exe")
        : join(stageDir, "python", "bin", "python3")
      await runAcpSmoke(smokePython, ["-I", "-B", "-X", "utf8", "-m", "harness_agent", "acp"], {
        PYTHONNOUSERSITE: "1",
        PYTHONUTF8: "1",
        PYTHONDONTWRITEBYTECODE: "1",
      })
      if (!isWin) {
        await runAcpSmoke(join(stageDir, "bin", "harness-agent"), ["acp"], {})
      }
      console.log(`[package-agent] ACP 隔离冒烟通过。`)
    }

    let npmPackage
    let npmTarballPath
    let npmTarballSha256
    if (npmOutDir) {
      rmSync(npmOutDir, { recursive: true, force: true })
      mkdirSync(npmOutDir, { recursive: true })
      cpSync(stageDir, npmOutDir, { recursive: true, verbatimSymlinks: true })
      if (!isWin) {
        materializePosixNpmBinaries(join(npmOutDir, "python"))
      }
      stripBytecodeCaches(join(npmOutDir, "python"))
      npmPackage = buildNpmPackageManifest({
        platform,
        arch,
        version,
        scope: rawOptions.npmScope ?? "@za38.03",
        name: rawOptions.npmName ?? "",
      })
      writeNpmPackageFiles(npmOutDir, npmPackage)
      if (!rawOptions.noSmoke) {
        const npmSmokePython = isWin
          ? join(npmOutDir, "python", "python.exe")
          : join(npmOutDir, "python", "bin", "python3")
        await runAcpSmoke(npmSmokePython, ["-I", "-B", "-X", "utf8", "-m", "harness_agent", "acp"], {
          PYTHONNOUSERSITE: "1",
          PYTHONUTF8: "1",
          PYTHONDONTWRITEBYTECODE: "1",
        })
      }
      console.log(`[package-agent] 已生成 npm 平台包目录：${npmOutDir} (${npmPackage.name}@${npmPackage.version})`)

      if (rawOptions.npmPack) {
        mkdirSync(outDir, { recursive: true })
        const packInvocation = resolveNpmPackInvocation({
          platform,
          execPath: process.execPath,
          env: process.env,
        })
        const packOptions = {
          cwd: npmOutDir,
          encoding: "utf8",
          // 包含数千个 Python 文件时，npm pack --json 会输出超过默认 1 MiB 的文件清单。
          maxBuffer: 64 * 1024 * 1024,
          ...(packInvocation.shell ? { shell: true } : {}),
        }
        // Windows 上不经 shell 传递带空格/中文的路径参数，先在 npmOutDir 本地 pack 再移入 outDir。
        const packedRaw = execFileSync(packInvocation.command, packInvocation.args, packOptions)
        const parsedPack = JSON.parse(packedRaw)
        const packedName = Array.isArray(parsedPack) ? parsedPack[0]?.filename : undefined
        if (!packedName) {
          throw new Error("npm pack --json 未返回 tarball 文件名。")
        }
        const stagedTarball = join(npmOutDir, packedName)
        npmTarballPath = join(outDir, packedName)
        if (resolve(stagedTarball) !== resolve(npmTarballPath)) {
          cpSync(stagedTarball, npmTarballPath, { force: true })
          rmSync(stagedTarball, { force: true })
        }
        const result = writeSha256File(npmTarballPath)
        npmTarballSha256 = result.hash
        const sizeMiB = (statSync(npmTarballPath).size / (1024 * 1024)).toFixed(1)
        console.log(`[package-agent] 已输出 npm tarball：${npmTarballPath} (${sizeMiB} MiB, sha256=${npmTarballSha256.slice(0, 12)}...)`)
      }
    }

    let archivePath
    let sha256
    if (!rawOptions.noArchive) {
      const ext = isWin ? "zip" : "tar.gz"
      archivePath = join(outDir, `harness-agent-${version}-${platform}-${arch}.${ext}`)
      const result = createArchiveFromDir(stageDir, archivePath)
      sha256 = result.hash
      const sizeMiB = (statSync(archivePath).size / (1024 * 1024)).toFixed(1)
      console.log(`[package-agent] 已输出制品：${archivePath} (${sizeMiB} MiB, sha256=${sha256.slice(0, 12)}...)`)
    }

    return {
      version,
      platform,
      arch,
      pythonVersion: standaloneInfo.version,
      stageDir,
      archivePath,
      sha256,
      npmOutDir: npmOutDir || undefined,
      npmPackage,
      npmTarballPath,
      npmTarballSha256,
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}

function isMainEntry() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry))
  } catch {
    return false
  }
}

if (isMainEntry()) {
  const opts = parseArgs(process.argv.slice(2))
  packageAgent(opts).catch(error => {
    console.error(`[package-agent] 失败：${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
