#!/usr/bin/env node
/**
 * 【功能定义】Harness Agent npm 平台包统一 CI 构建入口（支持 Linux 跨平台打包 Windows x64 包，也支持 Windows 本机打包）：
 * 1. 自动清理旧构建产物，并在隔离临时目录中完成离线 Python 拉取/SHA-256 校验/解压，避免污染仓库工作区。
 * 2. 若宿主机未预装 `uv`，自动在独立临时 `tools-venv` 中从指定 PyPI 源安装 `uv`，绝不写入或污染目标 Python 的 `Scripts/`。
 * 3. 调用 `package-agent.mjs` 按 `agent/package.json`（或 `--npm-version` / `HARNESS_NPM_VERSION`）打包出目标平台 npm tarball，
 *    执行跨平台静态 PE64/ABI/补丁门禁（或本机 ACP 冒烟），默认输出带版本号的不可变产物
 *    `dist/harness-agent-<version>-<platform>-<arch>.tgz`（及 `.sha256`），避免单目录手工上传覆盖历史版本或命中缓存；
 *    仅在显式传入 `--fixed-filename` 时回退为旧固定文件名 `harness-agent-<platform>-<arch>.tgz`。
 * 4. 同时产出 `dist/agent-manifest.json`：使用实际构建的包名与版本（兼容 `--npm-version` 覆盖），记录
 *    包名/版本/平台/文件名/SHA-256/字节数。对象存储固定单目录分发时，先上传新版 `.tgz`（保留历史 `.tgz`），
 *    再覆盖 `agent-manifest.json`，Creator 端即可在兼容范围内静默预下载并在下次启动自动切换。
 *
 * 【协作边界】仅依赖 Node 内置模块（兼容 Node 20/21/22+），不要求在仓库根执行 `npm install`。
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, join, resolve } from "node:path"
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
    fixedFilename: env.HARNESS_FIXED_FILENAME?.trim() === "1",
    noSmoke: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "--no-smoke") opts.noSmoke = true
    else if (token === "--fixed-filename") opts.fixedFilename = true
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
  --dist-dir <dir>               产物与清单输出目录（默认 ./dist）
  --fixed-filename               兼容旧流程：输出固定文件名 harness-agent-<platform>-<arch>.tgz（默认带版本号）`)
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
 * 生成 `dist/` 下的 tarball 文件名：
 * 默认带版本号（`harness-agent-<version>-<platform>-<arch>.tgz`），使对象存储固定单目录可安全共存多个版本，
 * 避免新包覆盖旧包导致正在下载的客户端失败或 CDN/代理缓存串包；仅 `--fixed-filename` 时回退旧固定名。
 */
export function resolveDistTarballName({ version, targetPlatform, targetArch, fixedFilename = false }) {
  if (fixedFilename) return `harness-agent-${targetPlatform}-${targetArch}.tgz`
  const safeVersion = typeof version === "string" ? version.trim() : ""
  if (!safeVersion || safeVersion === "." || safeVersion === ".." || !/^[A-Za-z0-9._+-]+$/u.test(safeVersion)) {
    throw new Error(`无法生成带版本号的产物文件名，版本号非法：${version}`)
  }
  return `harness-agent-${safeVersion}-${targetPlatform}-${targetArch}.tgz`
}

/**
 * 写出对象存储分发用的产物清单 `agent-manifest.json`（与 tgz 同目录）。
 * 元数据优先使用本次实际构建的包名与版本（避免 `--npm-version` / `HARNESS_NPM_VERSION` 覆盖时
 * 清单与 tarball 内 `bundle-manifest.json` 脱节），缺省再回退读取 `agent/package.json`。
 * Creator 端据此比对版本兼容范围与哈希，不符或文件被替换都会显式拒绝。
 */
export function writeAgentManifest({
  distDir,
  fileName,
  sha256,
  repoRoot = REPO_ROOT,
  name,
  version,
  targetPlatform,
  targetArch,
  builtAt = new Date(),
}) {
  const filePath = join(distDir, fileName)
  if (!existsSync(filePath)) throw new Error(`无法生成分发清单，产物不存在：${filePath}`)
  let resolvedName = typeof name === "string" ? name.trim() : ""
  let resolvedVersion = typeof version === "string" ? version.trim() : ""
  if (!resolvedName || !resolvedVersion) {
    const agentPackage = JSON.parse(readFileSync(join(repoRoot, "agent", "package.json"), "utf8"))
    if (!resolvedName) resolvedName = typeof agentPackage.name === "string" ? agentPackage.name.trim() : ""
    if (!resolvedVersion) resolvedVersion = typeof agentPackage.version === "string" ? agentPackage.version.trim() : ""
  }
  if (!resolvedName || !resolvedVersion) {
    throw new Error("无法生成分发清单：缺少包名或版本号")
  }
  const manifest = {
    schemaVersion: 1,
    name: resolvedName,
    version: resolvedVersion,
    platform: targetPlatform,
    arch: targetArch,
    file: fileName,
    sha256: sha256.toLowerCase(),
    size: statSync(filePath).size,
    builtAt: builtAt.toISOString(),
  }
  const manifestPath = join(distDir, "agent-manifest.json")
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
  return { manifestPath, manifest }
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

/**
 * 在内网 PyPI simple 索引页中挑出宿主平台可用的 uv wheel。
 * uv 以静态二进制随 wheel 分发，因此可在不依赖宿主机 Python 版本的情况下取到可执行文件。
 * 返回去掉 `#sha256` 片段的绝对地址；无匹配返回空串。
 */
export function selectUvWheelUrl(html, { uvVersion, platform = process.platform, arch = process.arch, indexPageUrl }) {
  const prefix = `uv-${uvVersion}-`
  const matchesHost = name => {
    const lower = name.toLowerCase()
    if (platform === "win32") return lower.includes(arch === "arm64" ? "win_arm64" : "win_amd64")
    if (platform === "darwin") return lower.includes("macosx") && lower.includes(arch === "arm64" ? "arm64" : "x86_64")
    const wantArch = lower.includes(arch === "arm64" ? "aarch64" : "x86_64")
    return wantArch && (lower.includes("manylinux") || lower.includes("musllinux"))
  }
  let bestHref = ""
  let bestRank = -1
  for (const [, href, label] of html.matchAll(/href="([^"#]+)(?:#[^"]*)?"[^>]*>([^<]+)<\/a>/g)) {
    const name = label.trim()
    if (!name.startsWith(prefix) || !name.endsWith(".whl") || !matchesHost(name)) continue
    const rank = name.toLowerCase().includes("manylinux_2_17") ? 2 : 1
    if (rank > bestRank) {
      bestHref = href
      bestRank = rank
    }
  }
  if (!bestHref) return ""
  const base = indexPageUrl.endsWith("/") ? indexPageUrl : `${indexPageUrl}/`
  try {
    return new URL(bestHref, base).toString()
  } catch {
    return ""
  }
}

/**
 * 把 uv wheel 中的静态二进制解到临时目录并自检；失败时由调用方回退到 venv + pip。
 */
export function extractUvBinaryFromIndex({ uvVersion, pypiIndex, tmpRoot, curlCmd = process.platform === "win32" ? "curl.exe" : "curl" }) {
  const isHostWin = process.platform === "win32"
  const binDir = join(tmpRoot, "tools-bin")
  mkdirSync(binDir, { recursive: true })
  const indexPageUrl = `${pypiIndex.replace(/\/+$/, "")}/uv/`
  const pagePath = join(binDir, "uv-index.html")
  console.log(`[ci-build-agent] 从内网 PyPI 直接解出 uv==${uvVersion} 静态二进制（不依赖宿主机 Python 版本）...`)
  execFileSync(curlCmd, ["-fsSL", "-o", pagePath, indexPageUrl], { stdio: "inherit" })
  const wheelUrl = selectUvWheelUrl(readFileSync(pagePath, "utf8"), { uvVersion, indexPageUrl })
  if (!wheelUrl) {
    throw new Error(`内网 PyPI 未提供 ${process.platform}-${process.arch} 的 uv==${uvVersion} wheel`)
  }
  const wheelPath = join(binDir, basename(wheelUrl))
  execFileSync(curlCmd, ["-fsSL", "-o", wheelPath, wheelUrl], { stdio: "inherit" })

  const member = `uv-${uvVersion}.data/scripts/${isHostWin ? "uv.exe" : "uv"}`
  const payload = readZipMember(wheelPath, member, 256 * 1024 * 1024)
  if (!payload || payload.length < 1024 * 1024) {
    throw new Error(`从 ${basename(wheelPath)} 解出的 uv 二进制体积异常（${payload?.length ?? 0} 字节）`)
  }
  const uvPath = join(binDir, isHostWin ? "uv.exe" : "uv")
  writeFileSync(uvPath, payload)
  if (!isHostWin) chmodSync(uvPath, 0o755)
  execFileSync(uvPath, ["--version"], { stdio: "inherit" })
  console.log(`[ci-build-agent] uv 静态二进制就绪：${uvPath}`)
  return binDir
}

/**
 * 从 zip/wheel 中取出单个成员内容：优先 `unzip`（Linux 构建镜像自带），
 * Windows 回退系统自带 bsdtar（Git Bash 的 GNU tar 读不了 zip，故不按 PATH 找 tar）。
 */
function readZipMember(archivePath, member, maxBuffer) {
  const attempts = [{ command: "unzip", args: ["-p", archivePath, member] }]
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows"
    attempts.push({
      command: join(systemRoot, "System32", "tar.exe"),
      args: ["-xOf", basename(archivePath), member],
      options: { cwd: dirname(archivePath) },
    })
  }
  let lastError
  for (const attempt of attempts) {
    try {
      return execFileSync(attempt.command, attempt.args, { maxBuffer, ...(attempt.options || {}) })
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`无法从 ${basename(archivePath)} 解出 ${member}`)
}

function ensureUvInPath({ uvBin, uvVersion, pypiIndex, hostPython, tmpRoot, curlCmd }) {
  if (uvBin) {
    if (!existsSync(uvBin)) throw new Error(`指定的 --uv-bin 不存在：${uvBin}`)
    return dirname(resolve(uvBin))
  }
  if (commandWorks("uv", ["--version"])) {
    console.log(`[ci-build-agent] 复用构建机已有 uv。`)
    return ""
  }
  if (pypiIndex) {
    try {
      return extractUvBinaryFromIndex({ uvVersion, pypiIndex, tmpRoot, curlCmd })
    } catch (error) {
      console.warn(
        `[ci-build-agent] 直接解出 uv 失败（${error instanceof Error ? error.message : String(error)}），回退到 venv + pip 安装。`,
      )
    }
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

/**
 * 内网流水线的“发布依赖”步骤会在仓库根读取 `package.json` 解析制品信息（包名、版本、
 * 是否可发布），解析不出来就直接 “Failed to parse artifact info” 中断。本仓库根清单是
 * workspace 聚合器——只有 `name` 与 `private`，既没有 `version`，也不带 scope。
 *
 * 因此在 CI 场景下把待发布 npm 平台包的元数据回填到根清单，让该步骤能解析到真实的
 * 包名与版本；原文件备份为 `package.json.ci-original` 便于人工还原，本地构建不触发
 * （只有 `CI` 或显式 `HARNESS_CI_PUBLISH_METADATA=1` 才写）。返回写入的 name@version。
 */
export function stampRootPublishMetadata(repoRoot, env = process.env, overrides = {}) {
  if (!(env.CI || env.HARNESS_CI_PUBLISH_METADATA === "1")) return null
  const rootManifestPath = join(repoRoot, "package.json")
  const agentManifest = JSON.parse(readFileSync(join(repoRoot, "agent", "package.json"), "utf8"))
  const backupPath = join(repoRoot, "package.json.ci-original")
  if (!existsSync(backupPath)) cpSync(rootManifestPath, backupPath)
  const resolvedName = (typeof overrides.name === "string" && overrides.name.trim()) || agentManifest.name
  const resolvedVersion =
    (typeof overrides.version === "string" && overrides.version.trim()) ||
    env.HARNESS_NPM_VERSION?.trim() ||
    agentManifest.version
  // 只保留 npm 发布所需的字段：workspaces/scripts/devDependencies 属于开发期装配，
  // 写进发布清单会让平台把它当成可安装的聚合器而不是待发布的平台包。
  const manifest = {
    name: resolvedName,
    version: resolvedVersion,
    description: agentManifest.description,
    license: agentManifest.license,
    private: false,
    os: agentManifest.os,
    cpu: agentManifest.cpu,
    files: agentManifest.files,
  }
  writeFileSync(rootManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
  return `${manifest.name}@${manifest.version}`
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
      // Windows bsdtar 会把带盘符的绝对路径当成 host:path，故在压缩包所在目录用相对文件名解压。
      execFileSync(tarCmd, ["-xzf", basename(archivePath), "-C", extractDir], {
        cwd: dirname(archivePath),
        stdio: "inherit",
      })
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
      curlCmd,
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
    const distTarballName = resolveDistTarballName({
      version: result.version,
      targetPlatform: opts.targetPlatform,
      targetArch: opts.targetArch,
      fixedFilename: opts.fixedFilename,
    })
    const distTarballPath = join(opts.distDir, distTarballName)
    cpSync(result.npmTarballPath, distTarballPath, { force: true })
    const distSha = writeSha256File(distTarballPath)
    const sizeMiB = (statSync(distTarballPath).size / (1024 * 1024)).toFixed(1)
    const isPrerelease = result.version.includes("-")

    const agentManifest = writeAgentManifest({
      distDir: opts.distDir,
      fileName: distTarballName,
      sha256: distSha.hash,
      name: result.npmPackage.name,
      version: result.version,
      targetPlatform: opts.targetPlatform,
      targetArch: opts.targetArch,
    })

    console.log(`[ci-build-agent] 构建完成：`)
    console.log(`  包名与版本: ${result.npmPackage.name}@${result.version}`)
    console.log(`  目标平台  : ${result.platform}-${result.arch} (${result.crossTarget ? "跨平台构建" : "本机构建"})`)
    console.log(`  交付产物  : ${distTarballPath} (${sizeMiB} MiB, sha256=${distSha.hash})`)
    console.log(`  分发清单  : ${agentManifest.manifestPath}`)
    console.log(`  上传顺序  : 1) 先上传 ${distTarballName}（及 .sha256）到对象存储固定目录（保留旧版本 .tgz 便于回滚）；`)
    console.log(`              2) 再覆盖上传 agent-manifest.json（建议留存旧清单，需要回滚时把旧清单覆盖回去即可）。`)
    console.log(`  发布建议  : ${isPrerelease ? `预发布版本，如走 npm 备选通道请携带 --tag beta` : `正式版本，如走 npm 备选通道无需 --tag（默认 latest）`}`)

    const stampedManifest = stampRootPublishMetadata(REPO_ROOT, process.env, {
      name: result.npmPackage.name,
      version: result.version,
    })
    if (stampedManifest) {
      // 流水线日志常出现中文乱码，这里保留纯 ASCII 标记 publish-metadata 供检索确认。
      console.log(`[ci-build-agent] publish-metadata=${stampedManifest}；已写入根 package.json 供“发布依赖”步骤解析，原文件备份为 package.json.ci-original。`)
    } else {
      console.log(`[ci-build-agent] publish-metadata=skipped；未检测到 CI 或 HARNESS_CI_PUBLISH_METADATA=1，根 package.json 保持 workspace 聚合器形态。`)
    }

    if (process.env.HARNESS_KEEP_INTERMEDIATE?.trim() !== "1") {
      // 解包后的 Python 树只是中间产物而非交付物：留在工作区会被流水线安全扫描当作源码，
      // 进而把依赖自带的 tests / 第三方集成目录误判为漏洞组件。本地联调需要保留时设 HARNESS_KEEP_INTERMEDIATE=1。
      for (const stale of [result.stageDir, join(REPO_ROOT, "tmp", "package"), opts.outDir, join(REPO_ROOT, "release")]) {
        rmSync(stale, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
      }
      console.log(`[ci-build-agent] 已清理中间产物（release/ 与 tmp/package/），交付物仅 dist/${distTarballName}、${distTarballName}.sha256 与 agent-manifest.json。`)
    }

    return {
      ...result,
      distTarballName,
      distTarballPath,
      distTarballSha256: distSha.hash,
      manifestPath: agentManifest.manifestPath,
      fixedTarballPath: distTarballPath,
      fixedTarballSha256: distSha.hash,
    }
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
