#!/usr/bin/env node
/**
 * 【功能定义】Harness Agent npm 平台包统一 CI 构建入口（支持 Linux 跨平台打包 Windows x64 包，也支持 Windows 本机打包）：
 * 1. 自动清理旧构建产物，并在隔离临时目录中完成离线 Python 拉取/SHA-256 校验/解压，避免污染仓库工作区。
 * 2. 若宿主机未预装 `uv`，自动在独立临时 `tools-venv` 中从指定 PyPI 源安装 `uv`，绝不写入或污染目标 Python 的 `Scripts/`。
 * 3. 调用 `package-agent.mjs` 按 `agent/package.json`（或 `HARNESS_NPM_VERSION`）打包出目标平台 npm tarball，
 *    执行跨平台静态 PE64/ABI/补丁门禁（或本机 ACP 冒烟），并复制为固定文件名 `dist/harness-agent-<platform>-<arch>.tgz`，
 *    使下游发布步骤无需随版本号修改命令参数。
 *
 * 【协作边界】仅依赖 Node 内置模块（兼容 Node 20/21/22+），不要求在仓库根执行 `npm install`。
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { packageAgent, writeSha256File } from "./package-agent.mjs"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

export function parseCiArgs(argv, env = process.env) {
  const opts = {
    targetPlatform: env.HARNESS_TARGET_PLATFORM?.trim() || "win32",
    targetArch: env.HARNESS_TARGET_ARCH?.trim() || "x64",
    pythonRoot: env.HARNESS_STANDALONE_PYTHON_ROOT?.trim() ? resolve(env.HARNESS_STANDALONE_PYTHON_ROOT.trim()) : "",
    pythonArchive: env.HARNESS_PYTHON_ARCHIVE_PATH?.trim() ? resolve(env.HARNESS_PYTHON_ARCHIVE_PATH.trim()) : "",
    pythonArchiveUrl: env.HARNESS_PYTHON_ARCHIVE_URL?.trim() || "",
    pythonArchiveSha256: env.HARNESS_PYTHON_ARCHIVE_SHA256?.trim().toLowerCase() || "",
    pypiIndex: env.HARNESS_PYPI_INDEX?.trim() || env.UV_DEFAULT_INDEX?.trim() || env.UV_INDEX_URL?.trim() || "",
    uvVersion: env.HARNESS_UV_VERSION?.trim() || "0.11.1",
    uvBin: env.HARNESS_UV_BIN?.trim() || "",
    hostPython: env.HARNESS_HOST_PYTHON?.trim() || "",
    npmVersion: env.HARNESS_NPM_VERSION?.trim() || "",
    distDir: resolve(REPO_ROOT, env.HARNESS_DIST_DIR?.trim() || "dist"),
    outDir: resolve(REPO_ROOT, "release", "agent"),
    noSmoke: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "--no-smoke") opts.noSmoke = true
    else if (token === "--target-platform" && argv[i + 1]) opts.targetPlatform = argv[++i].trim()
    else if (token.startsWith("--target-platform=")) opts.targetPlatform = token.slice(18).trim()
    else if (token === "--target-arch" && argv[i + 1]) opts.targetArch = argv[++i].trim()
    else if (token.startsWith("--target-arch=")) opts.targetArch = token.slice(14).trim()
    else if (token === "--python-root" && argv[i + 1]) opts.pythonRoot = resolve(argv[++i])
    else if (token.startsWith("--python-root=")) opts.pythonRoot = resolve(token.slice(14))
    else if (token === "--python-archive" && argv[i + 1]) opts.pythonArchive = resolve(argv[++i])
    else if (token.startsWith("--python-archive=")) opts.pythonArchive = resolve(token.slice(17))
    else if (token === "--python-archive-url" && argv[i + 1]) opts.pythonArchiveUrl = argv[++i].trim()
    else if (token.startsWith("--python-archive-url=")) opts.pythonArchiveUrl = token.slice(21).trim()
    else if (token === "--python-archive-sha256" && argv[i + 1]) opts.pythonArchiveSha256 = argv[++i].trim().toLowerCase()
    else if (token.startsWith("--python-archive-sha256=")) opts.pythonArchiveSha256 = token.slice(24).trim().toLowerCase()
    else if (token === "--pypi-index" && argv[i + 1]) opts.pypiIndex = argv[++i].trim()
    else if (token.startsWith("--pypi-index=")) opts.pypiIndex = token.slice(13).trim()
    else if (token === "--uv-version" && argv[i + 1]) opts.uvVersion = argv[++i].trim()
    else if (token.startsWith("--uv-version=")) opts.uvVersion = token.slice(13).trim()
    else if (token === "--uv-bin" && argv[i + 1]) opts.uvBin = argv[++i].trim()
    else if (token.startsWith("--uv-bin=")) opts.uvBin = token.slice(9).trim()
    else if (token === "--host-python" && argv[i + 1]) opts.hostPython = argv[++i].trim()
    else if (token.startsWith("--host-python=")) opts.hostPython = token.slice(14).trim()
    else if (token === "--npm-version" && argv[i + 1]) opts.npmVersion = argv[++i].trim()
    else if (token.startsWith("--npm-version=")) opts.npmVersion = token.slice(14).trim()
    else if (token === "--dist-dir" && argv[i + 1]) opts.distDir = resolve(argv[++i])
    else if (token.startsWith("--dist-dir=")) opts.distDir = resolve(token.slice(11))
    else if (token === "--help" || token === "-h") {
      console.log(`用法: node scripts/packaging/ci-build-agent.mjs [选项]
  --target-platform <os>         目标平台（默认 win32，亦可设 HARNESS_TARGET_PLATFORM）
  --target-arch <arch>           目标架构（默认 x64，亦可设 HARNESS_TARGET_ARCH）
  --python-root <dir>            已解压的目标平台独立 Python 根目录（亦可用 HARNESS_STANDALONE_PYTHON_ROOT）
  --python-archive <file>        本地离线 Python .tar.gz 路径（亦可用 HARNESS_PYTHON_ARCHIVE_PATH）
  --python-archive-url <url>     内网镜像/COS 的 Python .tar.gz 下载地址（亦可用 HARNESS_PYTHON_ARCHIVE_URL）
  --python-archive-sha256 <hex>  Python 压缩包预期 SHA-256（亦可用 HARNESS_PYTHON_ARCHIVE_SHA256）
  --pypi-index <url>             内网 PyPI simple 索引地址（亦可用 HARNESS_PYPI_INDEX / UV_DEFAULT_INDEX）
  --uv-version <ver>             自动安装 uv 的版本（默认 0.11.1）
  --uv-bin <path>                显式指定已有 uv 可执行文件（亦可用 HARNESS_UV_BIN）
  --host-python <bin>            宿主机 Python 3 可执行文件（用于安装 uv 与运行补丁脚本）
  --npm-version <ver>            覆盖包版本（默认读取 agent/package.json，亦可用 HARNESS_NPM_VERSION）
  --dist-dir <dir>               固定文件名产物输出目录（默认 ./dist）`)
      process.exit(0)
    }
  }
  return opts
}

export function extractTrustedHost(indexUrl) {
  if (!indexUrl) return ""
  try {
    const parsed = new URL(indexUrl)
    return parsed.protocol === "http:" ? parsed.hostname : ""
  } catch {
    return ""
  }
}

export function verifyFileSha256(filePath, expectedHex) {
  const actual = createHash("sha256").update(readFileSync(filePath)).digest("hex").toLowerCase()
  const expected = expectedHex.trim().toLowerCase()
  if (actual !== expected) {
    throw new Error(`文件 SHA-256 校验失败 (${filePath})：期望 ${expected}，实际 ${actual}`)
  }
  return actual
}

/**
 * 自动识别解压后的 Python 根目录，兼容无顶层包装、单层包装目录（如 python/）以及 install/ 布局。
 */
export function locateExtractedPythonRoot(extractDir, targetPlatform = "win32") {
  const exeRel = targetPlatform === "win32" ? ["python.exe"] : ["bin", "python3"]
  const hasExe = dir => existsSync(join(dir, ...exeRel))
  if (hasExe(extractDir)) return extractDir
  if (hasExe(join(extractDir, "install"))) return join(extractDir, "install")

  const dirs = readdirSync(extractDir, { withFileTypes: true }).filter(entry => entry.isDirectory())
  for (const entry of dirs) {
    const candidate = join(extractDir, entry.name)
    if (hasExe(candidate)) return candidate
    if (hasExe(join(candidate, "install"))) return join(candidate, "install")
  }
  throw new Error(`解压后的目录中未找到 ${targetPlatform} Python 解释器：${extractDir}`)
}

function commandWorks(cmd, args) {
  try {
    execFileSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"] })
    return true
  } catch {
    return false
  }
}

function resolveHostPythonForTools(explicitHostPython, fallbackWinPython) {
  const candidates = []
  if (explicitHostPython?.trim()) candidates.push(explicitHostPython.trim())
  if (process.platform === "win32") {
    if (fallbackWinPython) candidates.push(fallbackWinPython)
    candidates.push("python", "python3")
  } else {
    candidates.push("python3", "python")
  }
  for (const candidate of candidates) {
    if (commandWorks(candidate, ["--version"])) return candidate
  }
  throw new Error("未找到可用的宿主机 Python 3（用于安装 uv 与运行补丁脚本），请安装 python3 或通过 --host-python 指定。")
}

function ensureUvInPath({ uvBin, uvVersion, pypiIndex, hostPython, tmpRoot }) {
  if (uvBin) {
    if (!existsSync(uvBin)) throw new Error(`指定的 --uv-bin 不存在：${uvBin}`)
    return dirname(resolve(uvBin))
  }
  if (commandWorks("uv", ["--version"])) {
    console.log(`[ci-build-agent] 复用构建机已有 uv。`)
    return ""
  }

  const toolsVenv = join(tmpRoot, "tools-venv")
  const isHostWin = process.platform === "win32"
  const venvBinDir = join(toolsVenv, isHostWin ? "Scripts" : "bin")
  const venvPython = join(venvBinDir, isHostWin ? "python.exe" : "python")
  console.log(`[ci-build-agent] 在独立临时目录 tools-venv 中安装 uv==${uvVersion}（不污染目标 Python）...`)
  execFileSync(hostPython, ["-m", "venv", toolsVenv], { stdio: "inherit" })

  const pipArgs = ["-m", "pip", "install", "-q", "--disable-pip-version-check"]
  if (pypiIndex) {
    pipArgs.push("-i", pypiIndex)
    const trustedHost = extractTrustedHost(pypiIndex)
    if (trustedHost) pipArgs.push("--trusted-host", trustedHost)
  }
  pipArgs.push(`uv==${uvVersion}`)
  execFileSync(venvPython, pipArgs, { stdio: "inherit" })
  const uvExe = join(venvBinDir, isHostWin ? "uv.exe" : "uv")
  if (!existsSync(uvExe)) {
    throw new Error(`安装 uv==${uvVersion} 后未找到可执行文件：${uvExe}`)
  }
  return venvBinDir
}

export async function runCiBuild(rawOpts = {}) {
  const opts = { ...parseCiArgs([]), ...rawOpts }
  const isHostWin = process.platform === "win32"
  const curlCmd = isHostWin ? "curl.exe" : "curl"
  const tarCmd = isHostWin ? "tar.exe" : "tar"

  const npmOutDir = resolve(REPO_ROOT, "release", "npm", `harness-agent-${opts.targetPlatform}-${opts.targetArch}`)
  for (const stale of [opts.distDir, opts.outDir, npmOutDir]) {
    rmSync(stale, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }

  const tmpRoot = mkdtempSync(join(tmpdir(), "harness-ci-agent-"))
  const savedEnv = {
    PATH: process.env.PATH,
    UV_DEFAULT_INDEX: process.env.UV_DEFAULT_INDEX,
    UV_INDEX_URL: process.env.UV_INDEX_URL,
  }

  try {
    let pythonRoot = opts.pythonRoot
    if (!pythonRoot) {
      let archivePath = opts.pythonArchive
      if (!archivePath) {
        if (!opts.pythonArchiveUrl) {
          throw new Error("请通过 --python-root、--python-archive 或 --python-archive-url（及对应环境变量）提供目标平台离线 Python。")
        }
        archivePath = join(tmpRoot, "python-standalone.tar.gz")
        console.log(`[ci-build-agent] 下载离线 Python 资产...`)
        execFileSync(curlCmd, ["-fsSL", "-o", archivePath, opts.pythonArchiveUrl], { stdio: "inherit" })
      }
      if (!existsSync(archivePath)) {
        throw new Error(`指定的离线 Python 压缩包不存在：${archivePath}`)
      }
      if (opts.pythonArchiveSha256) {
        verifyFileSha256(archivePath, opts.pythonArchiveSha256)
        console.log(`[ci-build-agent] 离线 Python 压缩包 SHA-256 校验通过。`)
      }
      const extractDir = join(tmpRoot, "python-extract")
      mkdirSync(extractDir, { recursive: true })
      execFileSync(tarCmd, ["-xzf", archivePath, "-C", extractDir], { stdio: "inherit" })
      pythonRoot = locateExtractedPythonRoot(extractDir, opts.targetPlatform)
    }

    const fallbackWinPython = isHostWin && opts.targetPlatform === "win32" ? join(pythonRoot, "python.exe") : ""
    const hostPython = resolveHostPythonForTools(opts.hostPython, fallbackWinPython)
    const extraUvBinDir = ensureUvInPath({
      uvBin: opts.uvBin,
      uvVersion: opts.uvVersion,
      pypiIndex: opts.pypiIndex,
      hostPython,
      tmpRoot,
    })
    if (extraUvBinDir) {
      process.env.PATH = `${extraUvBinDir}${delimiter}${process.env.PATH ?? ""}`
    }
    if (opts.pypiIndex) {
      process.env.UV_DEFAULT_INDEX = opts.pypiIndex
      process.env.UV_INDEX_URL = opts.pypiIndex
    }

    const result = await packageAgent({
      targetPlatform: opts.targetPlatform,
      targetArch: opts.targetArch,
      pythonRoot,
      hostPython,
      npm: true,
      noArchive: true,
      npmPack: true,
      noSmoke: opts.noSmoke,
      outDir: opts.outDir,
      npmOutDir,
      ...(opts.npmVersion ? { npmVersion: opts.npmVersion } : {}),
    })

    if (!result.npmTarballPath || !existsSync(result.npmTarballPath)) {
      throw new Error("打包未产出 npm tarball。")
    }

    mkdirSync(opts.distDir, { recursive: true })
    const fixedTarballName = `harness-agent-${opts.targetPlatform}-${opts.targetArch}.tgz`
    const fixedTarballPath = join(opts.distDir, fixedTarballName)
    cpSync(result.npmTarballPath, fixedTarballPath, { force: true })
    const fixedSha = writeSha256File(fixedTarballPath)
    const sizeMiB = (statSync(fixedTarballPath).size / (1024 * 1024)).toFixed(1)
    const isPrerelease = result.version.includes("-")

    console.log(`[ci-build-agent] 构建完成：`)
    console.log(`  包名与版本: ${result.npmPackage.name}@${result.version}`)
    console.log(`  目标平台  : ${result.platform}-${result.arch} (${result.crossTarget ? "跨平台构建" : "本机构建"})`)
    console.log(`  固定产物  : ${fixedTarballPath} (${sizeMiB} MiB, sha256=${fixedSha.hash})`)
    console.log(`  发布建议  : ${isPrerelease ? `预发布版本，发布命令请携带 --tag beta` : `正式版本，发布命令无需 --tag（默认 latest）`}`)

    return { ...result, fixedTarballPath, fixedTarballSha256: fixedSha.hash }
  } finally {
    if (savedEnv.PATH === undefined) delete process.env.PATH
    else process.env.PATH = savedEnv.PATH
    if (savedEnv.UV_DEFAULT_INDEX === undefined) delete process.env.UV_DEFAULT_INDEX
    else process.env.UV_DEFAULT_INDEX = savedEnv.UV_DEFAULT_INDEX
    if (savedEnv.UV_INDEX_URL === undefined) delete process.env.UV_INDEX_URL
    else process.env.UV_INDEX_URL = savedEnv.UV_INDEX_URL
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}

function isMainEntry() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return resolve(fileURLToPath(import.meta.url)) === resolve(entry)
  } catch {
    return false
  }
}

if (isMainEntry()) {
  const opts = parseCiArgs(process.argv.slice(2))
  runCiBuild(opts).catch(error => {
    console.error(`[ci-build-agent] 失败：${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
