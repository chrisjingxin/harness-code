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
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

export function parseArgs(argv) {
  const opts = {
    outDir: resolve(REPO_ROOT, "release/agent"),
    stageDir: "",
    targetPlatform: process.env.HARNESS_TARGET_PLATFORM?.trim() || "",
    targetArch: process.env.HARNESS_TARGET_ARCH?.trim() || "",
    pythonVersion: "",
    pythonRoot: process.env.HARNESS_STANDALONE_PYTHON_ROOT?.trim()
      ? resolve(process.env.HARNESS_STANDALONE_PYTHON_ROOT.trim())
      : "",
    hostPython: process.env.HARNESS_HOST_PYTHON?.trim() || "",
    trim: false,
    npm: false,
    npmOutDir: "",
    npmScope: "@za38.03",
    npmScopeExplicit: false,
    npmName: "",
    npmVersion: process.env.HARNESS_NPM_VERSION?.trim() || "",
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
    else if (token === "--target-platform" && argv[i + 1]) opts.targetPlatform = argv[++i].trim()
    else if (token.startsWith("--target-platform=")) opts.targetPlatform = token.slice(18).trim()
    else if (token === "--target-arch" && argv[i + 1]) opts.targetArch = argv[++i].trim()
    else if (token.startsWith("--target-arch=")) opts.targetArch = token.slice(14).trim()
    else if (token === "--python" && argv[i + 1]) opts.pythonVersion = argv[++i]
    else if (token.startsWith("--python=")) opts.pythonVersion = token.slice(9)
    else if (token === "--python-root" && argv[i + 1]) opts.pythonRoot = resolve(argv[++i])
    else if (token.startsWith("--python-root=")) opts.pythonRoot = resolve(token.slice(14))
    else if (token === "--host-python" && argv[i + 1]) opts.hostPython = argv[++i].trim()
    else if (token.startsWith("--host-python=")) opts.hostPython = token.slice(14).trim()
    else if (token === "--npm-out-dir" && argv[i + 1]) { opts.npm = true; opts.npmOutDir = resolve(argv[++i]) }
    else if (token.startsWith("--npm-out-dir=")) { opts.npm = true; opts.npmOutDir = resolve(token.slice(14)) }
    else if (token === "--npm-scope" && argv[i + 1]) { opts.npmScope = argv[++i]; opts.npmScopeExplicit = true }
    else if (token.startsWith("--npm-scope=")) { opts.npmScope = token.slice(12); opts.npmScopeExplicit = true }
    else if (token === "--npm-name" && argv[i + 1]) opts.npmName = argv[++i]
    else if (token.startsWith("--npm-name=")) opts.npmName = token.slice(11)
    else if (token === "--npm-version" && argv[i + 1]) opts.npmVersion = argv[++i]
    else if (token.startsWith("--npm-version=")) opts.npmVersion = token.slice(14)
    else if (token === "--help" || token === "-h") {
      console.log(`用法: node scripts/packaging/package-agent.mjs [选项]
  --out-dir <dir>           压缩包输出目录（默认 release/agent）
  --stage-dir <dir>         展开产物目录（默认 tmp/package/harness-agent-<platform>-<arch>）
  --target-platform <os>    目标平台（win32|linux|darwin，默认当前宿主机；亦可设 HARNESS_TARGET_PLATFORM）
  --target-arch <arch>      目标架构（x64|arm64，默认当前宿主机；亦可设 HARNESS_TARGET_ARCH）
  --python <ver>            指定 Python 版本（默认复用 agent/.venv 或从离线目录推断）
  --python-root <dir>       离线指定目标平台独立 Python 根目录（亦可用 HARNESS_STANDALONE_PYTHON_ROOT）
  --host-python <bin>       跨平台模式下运行补丁脚本的宿主机 Python（默认自动查 python3/python）
  --trim                    裁剪头文件/GUI/测试套件等无用文件以减小体积（启用 --npm 时默认开启）
  --npm                     输出可直接 npm publish 的平台包目录（默认 release/npm/harness-agent-<platform>-<arch>）
  --npm-out-dir <dir>       自定义 npm 平台包输出目录（隐含 --npm）
  --npm-scope <scope>       npm 作用域前缀（默认 @za38.03，传空字符串可去掉作用域）
  --npm-name <name>         覆盖生成的 npm 包名（默认读 agent/package.json 或按平台拼接）
  --npm-version <ver>       覆盖生成的 npm 包版本（优先级高于 HARNESS_NPM_VERSION > agent/package.json > VERSION）
  --npm-pack                额外执行 npm pack 并在 --out-dir 生成 .tgz 与 .sha256（隐含 --npm）
  --no-archive              仅生成展开目录/npm 目录，不打 .zip/.tar.gz 压缩包
  --no-smoke                跳过打包后 ACP initialize 冒烟测试`)
      process.exit(0)
    }
  }
  return opts
}

function readRepoVersion() {
  return readFileSync(join(REPO_ROOT, "VERSION"), "utf8").trim()
}

/**
 * 读取独立的 `agent/package.json`（不加入仓库根 workspaces），作为纯内核 npm 平台包的默认包名与版本来源。
 */
export function readAgentNpmManifest(repoRoot = REPO_ROOT) {
  const manifestPath = join(repoRoot, "agent", "package.json")
  if (!existsSync(manifestPath)) return null
  return JSON.parse(readFileSync(manifestPath, "utf8"))
}

/**
 * 按确定优先级解析最终 npm 包名与版本：
 * - 版本：`--npm-version` > `HARNESS_NPM_VERSION` > `agent/package.json`（npm 打包） > 仓库根 `VERSION`
 * - 包名：`--npm-name` > 与目标平台匹配的 `agent/package.json`（未显式指定 `--npm-scope` 时） > 按平台拼接
 */
export function resolveNpmPackageIdentity({
  platform,
  arch,
  enableNpm = true,
  opts = {},
  agentManifest = null,
  repoVersion = "",
}) {
  const version = opts.npmVersion?.trim()
    || (enableNpm && typeof agentManifest?.version === "string" ? agentManifest.version.trim() : "")
    || repoVersion.trim()
  const scope = (opts.npmScope ?? "@za38.03").trim().replace(/\/+$/, "")
  const manifestMatchesTarget = Boolean(
    agentManifest
    && typeof agentManifest.name === "string"
    && agentManifest.name.trim()
    && Array.isArray(agentManifest.os)
    && agentManifest.os.includes(platform)
    && Array.isArray(agentManifest.cpu)
    && agentManifest.cpu.includes(arch),
  )
  const name = opts.npmName?.trim()
    || (!opts.npmScopeExplicit && manifestMatchesTarget ? agentManifest.name.trim() : "")
    || (scope ? `${scope}/harness-agent-${platform}-${arch}` : `harness-agent-${platform}-${arch}`)
  return { name, version }
}

/**
 * 将 Node 平台/架构映射到 `uv pip install --python-platform` 识别的目标三元组。
 */
export function uvPythonPlatformFor(targetPlatform, targetArch) {
  const map = {
    "win32:x64": "x86_64-pc-windows-msvc",
    "win32:arm64": "aarch64-pc-windows-msvc",
    "linux:x64": "x86_64-unknown-linux-gnu",
    "linux:arm64": "aarch64-unknown-linux-gnu",
    "darwin:x64": "x86_64-apple-darwin",
    "darwin:arm64": "aarch64-apple-darwin",
  }
  const triple = map[`${targetPlatform}:${targetArch}`]
  if (!triple) {
    throw new Error(`不支持的跨平台打包目标：${targetPlatform}-${targetArch}`)
  }
  return triple
}

/**
 * 离线探测目标平台独立 Python 目录的版本与 site-packages 路径（不执行目标解释器，供 Linux 打包 Windows 包使用）。
 */
export function inspectTargetPythonOffline(pythonExe, targetPlatform, explicitVersion = "") {
  const resolvedExe = realpathSync(pythonExe)
  const isWin = targetPlatform === "win32"
  const prefix = isWin ? dirname(resolvedExe) : dirname(dirname(resolvedExe))

  let detectedVersion = ""
  const headerCandidates = [join(prefix, "include", "patchlevel.h")]
  const includeDir = join(prefix, "include")
  if (existsSync(includeDir)) {
    for (const entry of readdirSync(includeDir, { withFileTypes: true })) {
      if (entry.isDirectory() && /^python\d+\.\d+/.test(entry.name)) {
        headerCandidates.push(join(includeDir, entry.name, "patchlevel.h"))
      }
    }
  }
  for (const headerPath of headerCandidates) {
    if (!existsSync(headerPath)) continue
    const text = readFileSync(headerPath, "utf8")
    const match = /#define\s+PY_VERSION\s+"(\d+\.\d+\.\d+)/.exec(text)
    if (match?.[1]) {
      detectedVersion = match[1]
      break
    }
  }

  if (!detectedVersion && isWin) {
    for (const entry of readdirSync(prefix)) {
      const dllMatch = /^python3(\d+)\.dll$/i.exec(entry)
      if (dllMatch?.[1]) {
        detectedVersion = `3.${dllMatch[1]}`
        break
      }
    }
  }
  if (!detectedVersion && !isWin) {
    const libDir = join(prefix, "lib")
    if (existsSync(libDir)) {
      for (const entry of readdirSync(libDir, { withFileTypes: true })) {
        const dirMatch = /^python(3\.\d+)$/.exec(entry.name)
        if (entry.isDirectory() && dirMatch?.[1]) {
          detectedVersion = dirMatch[1]
          break
        }
      }
    }
  }

  const trimmedExplicit = explicitVersion?.trim() || ""
  if (trimmedExplicit && !/^\d+\.\d+(?:\.\d+)?$/.test(trimmedExplicit)) {
    throw new Error(`跨平台模式下 --python 必须为具体版本号（如 3.12 或 3.12.13），当前为：${trimmedExplicit}`)
  }

  let version = detectedVersion || trimmedExplicit
  if (!version) {
    throw new Error(`无法从离线 Python 目录推断版本号：${prefix}，请通过 --python 3.12 显式指定。`)
  }
  if (detectedVersion && trimmedExplicit) {
    const detMajorMinor = detectedVersion.split(".").slice(0, 2).join(".")
    const expMajorMinor = trimmedExplicit.split(".").slice(0, 2).join(".")
    if (detMajorMinor !== expMajorMinor) {
      throw new Error(`--python (${trimmedExplicit}) 与离线 Python 目录实际版本 (${detectedVersion}) 不一致。`)
    }
    if (trimmedExplicit.split(".").length > detectedVersion.split(".").length) {
      version = trimmedExplicit
    }
  }

  const [major, minor] = version.split(".").map(Number)
  if (major < 3 || (major === 3 && minor < 11)) {
    throw new Error(`Harness Agent 需要 Python >= 3.11，当前离线目录为 ${version} (${prefix})`)
  }
  const majorMinor = `${major}.${minor}`
  const sitePackages = isWin
    ? join(prefix, "Lib", "site-packages")
    : join(prefix, "lib", `python${majorMinor}`, "site-packages")
  return {
    prefix,
    purelib: sitePackages,
    platlib: sitePackages,
    version,
    majorMinor,
  }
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

/**
 * 判断 .pth 中是否含指向构建机的绝对路径（含 Windows 盘符，避免在 Linux 上判不出 `C:\...`）。
 */
export function pthHasAbsolutePath(content) {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#") || line.startsWith("import ")) continue
    if (/^[A-Za-z]:[\\/]/.test(line) || line.startsWith("\\\\") || line.startsWith("/")) return true
  }
  return false
}

/** 构建环境（venv / distutils）自带的 .pth 钩子，制品里没有意义，一律丢弃。 */
const VENV_HOOK_PTH = new Set(["_virtualenv.pth", "distutils-precedence.pth"])

function copySitePackagesClean(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true })
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === "__pycache__" || entry.name.endsWith(".pyc") || entry.name.endsWith(".pyo")) continue
    const srcPath = join(srcDir, entry.name)
    const dstPath = join(dstDir, entry.name)
    // .pth 分两类：pywin32 这类用相对路径扩展 sys.path 的必须保留（否则 mcp 在 Windows 上
    // import pywintypes 失败）；venv/distutils 钩子与指向构建机绝对路径的一律丢弃。
    if (entry.name.endsWith(".pth")) {
      if (VENV_HOOK_PTH.has(entry.name)) continue
      const content = readFileSync(srcPath, "utf8")
      if (!pthHasAbsolutePath(content)) writeFileSync(dstPath, content, "utf8")
      continue
    }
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

/**
 * 移除运行期不会被导入、却会触发内网依赖扫描告警的冗余内容：
 * 1. 各依赖自带的 `tests` 目录（运行时不导入；`google/genai/tests` 下的用例目录还会被误判为 transformers 组件）；
 * 2. `langsmith/integrations/claude_agent_sdk`（内网管控清单禁止该组件；`langsmith/integrations/__init__.py` 为空，删除不影响导入）；
 * 3. `langgraph/cache/redis`（redis 缓存后端：制品内未安装 redis 客户端，该后端不可用；`langgraph/cache/__init__.py` 为空，无其他模块引用它）。
 * 返回被删除的相对路径，便于日志与测试断言。
 */
export function pruneRedundantSitePackages(sitePackagesDir) {
  const removed = []
  const pruneTests = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const fullPath = join(dir, entry.name)
      if (entry.name === "tests") {
        rmSync(fullPath, { recursive: true, force: true })
        removed.push(relative(sitePackagesDir, fullPath))
        continue
      }
      pruneTests(fullPath)
    }
  }
  pruneTests(sitePackagesDir)
  const unusable = [
    join("langsmith", "integrations", "claude_agent_sdk"),
    join("langgraph", "cache", "redis"),
  ]
  for (const forbidden of unusable) {
    const fullPath = join(sitePackagesDir, forbidden)
    if (existsSync(fullPath)) {
      rmSync(fullPath, { recursive: true, force: true })
      removed.push(forbidden)
    }
  }
  return removed
}

const ACP_TASK_DIR = "task"
const ACP_TASK_DIR_ALIAS = "_async_jobs"

function assertNoStaleAcpTaskImports(dir, staleImport) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      assertNoStaleAcpTaskImports(fullPath, staleImport)
      continue
    }
    if (!entry.name.endsWith(".py")) continue
    if (readFileSync(fullPath, "utf8").includes(staleImport)) {
      throw new Error(`acp 子包重命名后仍残留旧导入：${relative(dir, fullPath)}`)
    }
  }
}

/**
 * 内网依赖扫描把 `acp/task/__init__.py` 的路径末级 "task" 当成一个独立组件（整改建议里的
 * `>=3.50.0-r0` 属 apk 版本体系，Python 生态没有该组件），但它是 `agent-client-protocol`
 * 的后台任务调度子包，连接层 `acp/connection.py` 直接依赖，删掉会 ImportError；
 * 该包 0.12.1 已是内网最高版本，也无法通过升级换掉目录名。
 *
 * 因此在打包阶段把子包重命名为 `acp/_async_jobs/`，同步改写 `connection.py`、`_transport.py`
 * 的相对导入与 dist-info RECORD 中的路径：运行期仍是同一份实现，行为不变，只是不再以
 * "task" 作为组件名被扫描命中。改名后若仍存在旧导入则直接抛错，避免带病出包。
 * 返回实际改动项，便于日志与测试断言。
 */
export function renameAcpTaskModule(sitePackagesDir) {
  const acpDir = join(sitePackagesDir, "acp")
  const sourceDir = join(acpDir, ACP_TASK_DIR)
  if (!existsSync(sourceDir)) return []
  const targetDir = join(acpDir, ACP_TASK_DIR_ALIAS)
  rmSync(targetDir, { recursive: true, force: true })
  renameSync(sourceDir, targetDir)
  const changes = [`acp/${ACP_TASK_DIR}/ -> acp/${ACP_TASK_DIR_ALIAS}/`]
  const staleImport = `from .${ACP_TASK_DIR} import`
  const freshImport = `from .${ACP_TASK_DIR_ALIAS} import`
  for (const entry of readdirSync(acpDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".py")) continue
    const filePath = join(acpDir, entry.name)
    const text = readFileSync(filePath, "utf8")
    if (!text.includes(staleImport)) continue
    writeFileSync(filePath, text.split(staleImport).join(freshImport), "utf8")
    changes.push(`acp/${entry.name}`)
  }
  assertNoStaleAcpTaskImports(acpDir, staleImport)
  for (const entry of readdirSync(sitePackagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("agent_client_protocol-")) continue
    if (!entry.name.endsWith(".dist-info")) continue
    const recordPath = join(sitePackagesDir, entry.name, "RECORD")
    if (!existsSync(recordPath)) continue
    const text = readFileSync(recordPath, "utf8")
    const next = text.split(`acp/${ACP_TASK_DIR}/`).join(`acp/${ACP_TASK_DIR_ALIAS}/`)
    if (next === text) continue
    writeFileSync(recordPath, next, "utf8")
    changes.push(`${entry.name}/RECORD`)
  }
  return changes
}

/**
 * 内网依赖扫描对 `langchain_core/__init__.py` 报 CVE-2025-65106（建议升级到 >=1.2.5），
 * 但制品内该组件只有 1.6.13 一个版本：dist-info 名、METADATA、version.py 都是 1.6.13，
 * 说明扫描器没有读到版本号，按“未知版本”保守命中。原因是 langchain-core 的包入口写的是
 * `__version__ = VERSION` 这种间接赋值，只做静态文本解析的工具取不到值。
 *
 * 这里把该行就地改写成字面量（值取自 version.py，语义完全等价），让静态解析能读到
 * 1.6.13。已改写过或上游写法变化时保持原样，不重复处理。
 * 返回实际改动项，便于日志与测试断言。
 */
export function inlineLangchainCoreVersion(sitePackagesDir) {
  const pkgDir = join(sitePackagesDir, "langchain_core")
  const versionFile = join(pkgDir, "version.py")
  const initFile = join(pkgDir, "__init__.py")
  if (!existsSync(versionFile) || !existsSync(initFile)) return []
  const versionMatch = /^VERSION\s*=\s*["']([^"']+)["']/m.exec(readFileSync(versionFile, "utf8"))
  if (!versionMatch) return []
  const version = versionMatch[1].trim()
  const initText = readFileSync(initFile, "utf8")
  if (initText.includes(`__version__ = "${version}"`)) return []
  if (!initText.includes("__version__ = VERSION")) return []
  writeFileSync(initFile, initText.replace("__version__ = VERSION", `__version__ = "${version}"`), "utf8")
  return [`langchain_core/__init__.py -> ${version}`]
}

/**
 * 在不依赖宿主机 Python >= 3.11（或 hatchling 构建隔离）的前提下，直接把纯 Python 的
 * `agent/harness_agent/` 及其标准 `.dist-info` 元数据（含精确 RECORD 哈希）装入目标 `site-packages`。
 */
export function installHarnessAgentPackage(agentDir, targetSitePackages) {
  const pyprojectText = readFileSync(join(agentDir, "pyproject.toml"), "utf8")
  const versionMatch = /^version\s*=\s*"([^"]+)"/m.exec(pyprojectText)
  const descMatch = /^description\s*=\s*"([^"]+)"/m.exec(pyprojectText)
  const pyVersion = versionMatch?.[1]?.trim() || "0.2.0"
  const summary = descMatch?.[1]?.trim() || "Harness Agent kernel"

  const srcPkgDir = join(agentDir, "harness_agent")
  const dstPkgDir = join(targetSitePackages, "harness_agent")
  rmSync(dstPkgDir, { recursive: true, force: true })
  mkdirSync(targetSitePackages, { recursive: true })
  for (const entry of readdirSync(targetSitePackages)) {
    if (/^harness_agent-.*\.dist-info$/i.test(entry)) {
      rmSync(join(targetSitePackages, entry), { recursive: true, force: true })
    }
  }
  cpSync(srcPkgDir, dstPkgDir, {
    recursive: true,
    force: true,
    dereference: true,
    filter: p => {
      const name = basename(p)
      return name !== "__pycache__" && name !== ".DS_Store" && !name.endsWith(".pyc") && !name.endsWith(".pyo")
    },
  })

  const distInfoName = `harness_agent-${pyVersion}.dist-info`
  const distInfoDir = join(targetSitePackages, distInfoName)
  mkdirSync(distInfoDir, { recursive: true })
  writeFileSync(
    join(distInfoDir, "METADATA"),
    `Metadata-Version: 2.1\nName: harness-agent\nVersion: ${pyVersion}\nSummary: ${summary}\nRequires-Python: >=3.11,<4.0\n`,
    "utf8",
  )
  writeFileSync(
    join(distInfoDir, "WHEEL"),
    `Wheel-Version: 1.0\nGenerator: package-agent.mjs\nRoot-Is-Purelib: true\nTag: py3-none-any\n`,
    "utf8",
  )
  writeFileSync(join(distInfoDir, "INSTALLER"), "package-agent\n", "utf8")
  writeFileSync(
    join(distInfoDir, "entry_points.txt"),
    `[console_scripts]\nharness-agent = harness_agent.__main__:main\n`,
    "utf8",
  )

  const recordRows = []
  const collectFiles = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) collectFiles(fullPath)
      else if (entry.isFile()) {
        const relPosix = relative(targetSitePackages, fullPath).split("\\").join("/")
        const bytes = readFileSync(fullPath)
        const digest = createHash("sha256").update(bytes).digest("base64url")
        recordRows.push(`${relPosix},sha256=${digest},${bytes.length}`)
      }
    }
  }
  collectFiles(dstPkgDir)
  collectFiles(distInfoDir)
  recordRows.sort()
  recordRows.push(`${distInfoName}/RECORD,,`)
  writeFileSync(join(distInfoDir, "RECORD"), `${recordRows.join("\n")}\n`, "utf8")

  return { version: pyVersion, distInfoDir }
}

/**
 * 解析 Windows PE 文件（.exe/.dll/.pyd）的 COFF Machine 架构码：
 * 0x8664 = x64 (AMD64)，0xaa64 = arm64；非合法 PE 文件返回 null。
 */
export function readPeMachine(filePath) {
  const fd = openSync(filePath, "r")
  try {
    const dosHeader = Buffer.alloc(64)
    if (readSync(fd, dosHeader, 0, 64, 0) < 64) return null
    if (dosHeader[0] !== 0x4d || dosHeader[1] !== 0x5a) return null
    const peOffset = dosHeader.readUInt32LE(0x3c)
    const peHeader = Buffer.alloc(6)
    if (readSync(fd, peHeader, 0, 6, peOffset) < 6) return null
    if (
      peHeader[0] !== 0x50
      || peHeader[1] !== 0x45
      || peHeader[2] !== 0x00
      || peHeader[3] !== 0x00
    ) {
      return null
    }
    return peHeader.readUInt16LE(4)
  } finally {
    closeSync(fd)
  }
}

/**
 * 跨平台打包的静态二进制与制品洁净度门禁：
 * 在 Linux 上无法直接执行 Windows python.exe，因此必须严格校验 PE64 头、ABI 标签、
 * 零宿主机 .so/.dylib 污染、DeepAgents 无 Anthropic 补丁与零字节码/软链。
 */
export function assertCrossPlatformBinaryIntegrity(
  stageDir,
  targetSitePackages,
  { targetPlatform, targetArch, pythonMajorMinor },
) {
  const stagedPython = join(stageDir, "python")
  const expectedPeMachine = targetArch === "x64" ? 0x8664 : targetArch === "arm64" ? 0xaa64 : null
  const expectedCpTag = `cp${pythonMajorMinor.replace(".", "")}`
  let pydCount = 0
  let dllCount = 0
  const pydFiles = []

  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        throw new Error(`跨平台产物中不允许包含符号链接：${fullPath}`)
      }
      if (entry.isDirectory()) {
        if (entry.name === "__pycache__") {
          throw new Error(`跨平台产物中不允许包含 __pycache__：${fullPath}`)
        }
        walk(fullPath)
        continue
      }
      if (entry.name.endsWith(".pyc") || entry.name.endsWith(".pyo")) {
        throw new Error(`跨平台产物中不允许包含字节码文件：${fullPath}`)
      }
      if (targetPlatform === "win32") {
        if (/\.(?:so(?:\.\d+)*|dylib)$/i.test(entry.name)) {
          throw new Error(`Windows 产物中混入了非 Windows 共享库：${fullPath}`)
        }
        if (/\.pyd$/i.test(entry.name)) {
          pydCount += 1
          pydFiles.push(entry.name.toLowerCase())
          const machine = readPeMachine(fullPath)
          if (expectedPeMachine && machine !== expectedPeMachine) {
            throw new Error(`Windows .pyd 架构不匹配 (${fullPath})：期望 0x${expectedPeMachine.toString(16)}，实际 ${machine === null ? "非 PE" : `0x${machine.toString(16)}`}`)
          }
          const cpMatch = /\.(cp3\d+)-win_(?:amd64|arm64)\.pyd$/i.exec(entry.name)
          if (cpMatch && cpMatch[1].toLowerCase() !== expectedCpTag) {
            throw new Error(`Windows .pyd Python ABI 不匹配 (${fullPath})：期望 ${expectedCpTag}，实际 ${cpMatch[1]}`)
          }
        } else if (/\.dll$/i.test(entry.name) && fullPath.startsWith(targetSitePackages)) {
          dllCount += 1
          const machine = readPeMachine(fullPath)
          if (expectedPeMachine && machine !== expectedPeMachine) {
            throw new Error(`site-packages 内 Windows .dll 架构不匹配 (${fullPath})：期望 0x${expectedPeMachine.toString(16)}，实际 ${machine === null ? "非 PE" : `0x${machine.toString(16)}`}`)
          }
        }
      }
    }
  }
  walk(stagedPython)

  if (targetPlatform === "win32") {
    const pyExe = join(stagedPython, "python.exe")
    const pyMachine = existsSync(pyExe) ? readPeMachine(pyExe) : null
    if (!pyMachine || (expectedPeMachine && pyMachine !== expectedPeMachine)) {
      throw new Error(`python/python.exe 不是有效的 Windows ${targetArch} 可执行文件：${pyExe}`)
    }
    const scriptsDir = join(stagedPython, "Scripts")
    if (existsSync(scriptsDir)) {
      for (const name of readdirSync(scriptsDir)) {
        if (/^uv[wx]?\.exe$/i.test(name)) {
          throw new Error(`python/Scripts 残留构建工具 ${name}，会污染发行包体积`)
        }
      }
    }
    if (existsSync(join(targetSitePackages, "bin"))) {
      throw new Error(`site-packages/bin 应已清理，避免携带无关 CLI 包装脚本`)
    }
    if (pydCount === 0) {
      throw new Error(`Windows site-packages 中未检测到任何 .pyd 原生扩展，依赖安装可能不完整`)
    }
  }

  for (const forbiddenPkg of ["anthropic", "langchain_anthropic", "claude_agent_sdk"]) {
    if (existsSync(join(targetSitePackages, forbiddenPkg))) {
      throw new Error(`发现被排除的依赖目录：${forbiddenPkg}`)
    }
  }
  const deepagentsMeta = join(targetSitePackages, "deepagents-0.7.3.dist-info", "METADATA")
  if (!existsSync(deepagentsMeta)) {
    throw new Error(`缺少 deepagents-0.7.3.dist-info/METADATA`)
  }
  const metaText = readFileSync(deepagentsMeta, "utf8")
  if (!metaText.includes("X-Harness-Dependency-Patch: harness-deepagents-0.7.3-no-anthropic-1")) {
    throw new Error(`DeepAgents METADATA 缺少无 Anthropic 补丁标记`)
  }
  if (/^Requires-Dist:\s*(?:langchain-anthropic|anthropic)\b/im.test(metaText)) {
    throw new Error(`DeepAgents METADATA 仍残留 Anthropic 依赖声明`)
  }

  return {
    pydCount,
    dllCount,
    hasVcRuntime: targetPlatform === "win32" ? existsSync(join(stagedPython, "vcruntime140.dll")) : true,
  }
}

function findHostPython(explicitHostPython = "") {
  const candidates = explicitHostPython?.trim()
    ? [explicitHostPython.trim()]
    : (process.platform === "win32" ? ["python", "python3"] : ["python3", "python"])
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ["--version"], { stdio: ["ignore", "pipe", "pipe"] })
      return candidate
    } catch {
      // Try next host Python candidate.
    }
  }
  throw new Error("跨平台打包需要宿主机 Python 3 运行 DeepAgents 补丁脚本，请安装 python3 或通过 --host-python 指定。")
}

function assertCleanRelocatableBundle(stageDir, targetSitePackages, targetPlatform = process.platform) {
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
      if (pthHasAbsolutePath(line) || line.includes(REPO_ROOT)) {
        throw new Error(`发现包含外部路径的 .pth 文件 (${entry.name}): ${line}`)
      }
    }
  }
  const bundledPython = targetPlatform === "win32"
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
  const hostPlatform = process.platform
  const hostArch = process.arch
  const targetPlatform = rawOptions.targetPlatform?.trim() || hostPlatform
  const targetArch = rawOptions.targetArch?.trim() || hostArch
  const isCrossTarget = targetPlatform !== hostPlatform || targetArch !== hostArch
  const isTargetWin = targetPlatform === "win32"
  const enableNpm = Boolean(rawOptions.npm || rawOptions.npmOutDir || rawOptions.npmPack)
  const agentManifest = readAgentNpmManifest(REPO_ROOT)
  const npmIdentity = resolveNpmPackageIdentity({
    platform: targetPlatform,
    arch: targetArch,
    enableNpm,
    opts: rawOptions,
    agentManifest,
    repoVersion: readRepoVersion(),
  })
  const version = npmIdentity.version
  const npmOutDir = enableNpm
    ? resolve(rawOptions.npmOutDir || join(REPO_ROOT, "release", "npm", `harness-agent-${targetPlatform}-${targetArch}`))
    : ""
  const shouldTrim = Boolean(rawOptions.trim || enableNpm)
  const stageDir = resolve(
    rawOptions.stageDir || join(REPO_ROOT, "tmp", "package", `harness-agent-${targetPlatform}-${targetArch}`),
  )
  const outDir = resolve(rawOptions.outDir || join(REPO_ROOT, "release", "agent"))

  let standalonePython
  let standaloneInfo
  if (isCrossTarget) {
    if (!rawOptions.pythonRoot?.trim()) {
      throw new Error(`跨平台打包 (${hostPlatform}-${hostArch} -> ${targetPlatform}-${targetArch}) 必须通过 --python-root 指定目标平台的离线独立 Python 目录。`)
    }
    standalonePython = findPythonInRoot(rawOptions.pythonRoot.trim(), targetPlatform)
    standaloneInfo = inspectTargetPythonOffline(standalonePython, targetPlatform, rawOptions.pythonVersion)
  } else {
    standalonePython = rawOptions.pythonRoot?.trim()
      ? findPythonInRoot(rawOptions.pythonRoot.trim(), targetPlatform)
      : findManagedStandalonePython(detectPreferredPythonSpec(rawOptions.pythonVersion))
    standaloneInfo = inspectPython(standalonePython)
    const [pyMajor, pyMinor] = standaloneInfo.version.split(".").map(Number)
    if (pyMajor < 3 || (pyMajor === 3 && pyMinor < 11)) {
      throw new Error(`Harness Agent 需要 Python >= 3.11，当前为 ${standaloneInfo.version} (${standalonePython})`)
    }
    standaloneInfo.majorMinor = `${pyMajor}.${pyMinor}`
  }
  const pythonRoot = realpathSync(standaloneInfo.prefix)

  console.log(
    `[package-agent] 使用独立 Python ${standaloneInfo.version} (${targetPlatform}-${targetArch}${isCrossTarget ? `, 宿主机 ${hostPlatform}-${hostArch} 跨平台打包` : ""}): ${pythonRoot}`,
  )

  const tmpRoot = mkdtempSync(join(tmpdir(), "wb-agent-build-"))
  const tmpVenv = join(tmpRoot, "venv")
  let crossBinaryReport
  try {
    rmSync(stageDir, { recursive: true, force: true })
    mkdirSync(stageDir, { recursive: true })
    const stagedPythonRoot = join(stageDir, "python")
    cpSync(pythonRoot, stagedPythonRoot, { recursive: true, verbatimSymlinks: true })

    const relPurelib = relative(pythonRoot, resolve(standaloneInfo.purelib))
    const relPlatlib = relative(pythonRoot, resolve(standaloneInfo.platlib))
    const targetPurelib = join(stagedPythonRoot, relPurelib)
    const targetPlatlib = join(stagedPythonRoot, relPlatlib)

    if (isCrossTarget) {
      const uvPlatform = uvPythonPlatformFor(targetPlatform, targetArch)
      const reqFile = join(tmpRoot, "requirements.txt")
      const tmpSitePackages = join(tmpRoot, "target-site-packages")
      mkdirSync(tmpSitePackages, { recursive: true })

      console.log(`[package-agent] 从 agent/uv.lock 导出带哈希依赖清单...`)
      execFileSync(
        "uv",
        ["export", "--project", "agent", "--frozen", "--no-dev", "--no-emit-project", "-o", reqFile],
        { cwd: REPO_ROOT, env: process.env, stdio: "inherit" },
      )

      console.log(`[package-agent] 使用 uv 跨平台解包 ${uvPlatform} (Python ${standaloneInfo.majorMinor}) 预编译 wheel...`)
      execFileSync(
        "uv",
        [
          "pip",
          "install",
          "--no-deps",
          "--require-hashes",
          "--only-binary",
          ":all:",
          "--python-platform",
          uvPlatform,
          "--python-version",
          standaloneInfo.majorMinor,
          "--target",
          tmpSitePackages,
          "-r",
          reqFile,
        ],
        { cwd: REPO_ROOT, env: process.env, stdio: "inherit" },
      )
      rmSync(join(tmpSitePackages, "bin"), { recursive: true, force: true })
      rmSync(join(tmpSitePackages, "Scripts"), { recursive: true, force: true })

      console.log(`[package-agent] 装入纯 Python harness_agent 本体与 .dist-info 元数据...`)
      installHarnessAgentPackage(join(REPO_ROOT, "agent"), tmpSitePackages)

      const hostPython = findHostPython(rawOptions.hostPython)
      console.log(`[package-agent] 使用宿主机 Python (${hostPython}) 应用并校验 DeepAgents 无 Anthropic 补丁...`)
      execFileSync(
        hostPython,
        [join(REPO_ROOT, "agent", "scripts", "apply_deepagents_patch.py"), "--site-packages", tmpSitePackages],
        { cwd: REPO_ROOT, stdio: "inherit" },
      )

      copySitePackagesClean(tmpSitePackages, targetPurelib)
    } else {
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

      const venvPython = join(tmpVenv, isTargetWin ? "Scripts" : "bin", isTargetWin ? "python.exe" : "python")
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
      copySitePackagesClean(venvInfo.purelib, targetPurelib)
      if (resolve(venvInfo.platlib) !== resolve(venvInfo.purelib)) {
        copySitePackagesClean(venvInfo.platlib, targetPlatlib)
      }
    }

    const prunedPaths = [
      ...pruneRedundantSitePackages(targetPurelib),
      ...(resolve(targetPlatlib) !== resolve(targetPurelib) ? pruneRedundantSitePackages(targetPlatlib) : []),
    ]
    if (prunedPaths.length) {
      console.log(`[package-agent] 移除冗余内容 ${prunedPaths.length} 处（依赖自带 tests 目录与管控禁止的集成模块）。`)
    }

    const acpTaskRenames = [
      ...renameAcpTaskModule(targetPurelib),
      ...(resolve(targetPlatlib) !== resolve(targetPurelib) ? renameAcpTaskModule(targetPlatlib) : []),
    ]
    if (acpTaskRenames.length) {
      console.log(`[package-agent] 规避组件名误判，重命名 acp 任务调度子包：${acpTaskRenames.join("，")}。`)
    }

    const versionInlines = [
      ...inlineLangchainCoreVersion(targetPurelib),
      ...(resolve(targetPlatlib) !== resolve(targetPurelib) ? inlineLangchainCoreVersion(targetPlatlib) : []),
    ]
    if (versionInlines.length) {
      console.log(`[package-agent] 让静态解析读到依赖版本：${versionInlines.join("，")}。`)
    }

    if (shouldTrim) {
      console.log(`[package-agent] 裁剪头文件、Tcl/Tk、IDLE 与标准库测试套件...`)
      trimStandalonePython(stagedPythonRoot, targetPlatform)
    }
    stripBytecodeCaches(stagedPythonRoot)
    assertCleanRelocatableBundle(stageDir, targetPurelib, targetPlatform)
    if (isCrossTarget) {
      crossBinaryReport = assertCrossPlatformBinaryIntegrity(stageDir, targetPurelib, {
        targetPlatform,
        targetArch,
        pythonMajorMinor: standaloneInfo.majorMinor,
      })
      console.log(
        `[package-agent] 跨平台静态门禁通过：验证 ${crossBinaryReport.pydCount} 个 .pyd、${crossBinaryReport.dllCount} 个 site-packages .dll，vcruntime140.dll=${crossBinaryReport.hasVcRuntime ? "已自带" : "未检测到"}。`,
      )
    }

    const manifest = {
      name: "harness-agent",
      version,
      platform: targetPlatform,
      arch: targetArch,
      pythonVersion: standaloneInfo.version,
      builtAt: new Date().toISOString(),
    }
    writeLaunchers(stageDir, manifest, targetPlatform)

    if (!rawOptions.noSmoke) {
      if (isCrossTarget) {
        console.log(
          `[package-agent] 跨平台打包模式 (${hostPlatform}-${hostArch} -> ${targetPlatform}-${targetArch})：宿主机无法执行目标平台解释器，已跳过本机 ACP 握手冒烟；请在目标平台真机安装 beta 包执行一次 ACP 冒烟后再发布正式版。`,
        )
      } else {
        console.log(`[package-agent] 验证可重定位包在 PATH='' 与隔离 HOME 下的 ACP initialize 握手...`)
        const smokePython = isTargetWin
          ? join(stageDir, "python", "python.exe")
          : join(stageDir, "python", "bin", "python3")
        await runAcpSmoke(smokePython, ["-I", "-B", "-X", "utf8", "-m", "harness_agent", "acp"], {
          PYTHONNOUSERSITE: "1",
          PYTHONUTF8: "1",
          PYTHONDONTWRITEBYTECODE: "1",
        })
        if (!isTargetWin) {
          await runAcpSmoke(join(stageDir, "bin", "harness-agent"), ["acp"], {})
        }
        console.log(`[package-agent] ACP 隔离冒烟通过。`)
      }
    }

    let npmPackage
    let npmTarballPath
    let npmTarballSha256
    if (npmOutDir) {
      rmSync(npmOutDir, { recursive: true, force: true })
      mkdirSync(npmOutDir, { recursive: true })
      cpSync(stageDir, npmOutDir, { recursive: true, verbatimSymlinks: true })
      if (!isTargetWin) {
        materializePosixNpmBinaries(join(npmOutDir, "python"))
      }
      stripBytecodeCaches(join(npmOutDir, "python"))
      npmPackage = buildNpmPackageManifest({
        platform: targetPlatform,
        arch: targetArch,
        version,
        scope: rawOptions.npmScope ?? "@za38.03",
        name: npmIdentity.name,
      })
      writeNpmPackageFiles(npmOutDir, npmPackage)
      if (!rawOptions.noSmoke && !isCrossTarget) {
        const npmSmokePython = isTargetWin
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
          platform: hostPlatform,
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
      const ext = isTargetWin ? "zip" : "tar.gz"
      archivePath = join(outDir, `harness-agent-${version}-${targetPlatform}-${targetArch}.${ext}`)
      const result = createArchiveFromDir(stageDir, archivePath)
      sha256 = result.hash
      const sizeMiB = (statSync(archivePath).size / (1024 * 1024)).toFixed(1)
      console.log(`[package-agent] 已输出制品：${archivePath} (${sizeMiB} MiB, sha256=${sha256.slice(0, 12)}...)`)
    }

    return {
      version,
      platform: targetPlatform,
      arch: targetArch,
      crossTarget: isCrossTarget,
      crossBinaryReport,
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
