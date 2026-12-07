#!/usr/bin/env node
/**
 * 【功能定义】可重定位 Harness Python Agent 打包脚本：
 * 1. 基于 `uv` 托管的独立 Python（`python-build-standalone`）与锁文件 `agent/uv.lock`，
 *    在临时虚拟环境中执行冻结、非可编辑安装（`--frozen --no-dev --no-editable`）。
 * 2. 对安装后的 `deepagents` 应用并校验 Harness 无 Anthropic 补丁。
 * 3. 组装不依赖原仓库和宿主 Python 的独立运行包（`<stageDir>/{python,bin,bundle-manifest.json}`），
 *    清理 `__pycache__`、检查 `.pth` 无逃逸路径、执行真实 ACP `initialize` 冒烟，并生成压缩包与 `.sha256`。
 *
 * 【协作边界】同时服务于 Electron 一体包（`extraResources/harness-agent`）与 Web 内网一键安装包。
 */
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

function parseArgs(argv) {
  const opts = {
    outDir: resolve(REPO_ROOT, "release/agent"),
    stageDir: "",
    pythonVersion: "",
    noArchive: false,
    noSmoke: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "--no-archive") opts.noArchive = true
    else if (token === "--no-smoke") opts.noSmoke = true
    else if (token === "--out-dir" && argv[i + 1]) opts.outDir = resolve(argv[++i])
    else if (token.startsWith("--out-dir=")) opts.outDir = resolve(token.slice(10))
    else if (token === "--stage-dir" && argv[i + 1]) opts.stageDir = resolve(argv[++i])
    else if (token.startsWith("--stage-dir=")) opts.stageDir = resolve(token.slice(12))
    else if (token === "--python" && argv[i + 1]) opts.pythonVersion = argv[++i]
    else if (token.startsWith("--python=")) opts.pythonVersion = token.slice(9)
    else if (token === "--help" || token === "-h") {
      console.log(`用法: node scripts/packaging/package-agent.mjs [选项]
  --out-dir <dir>     输出目录（默认 release/agent）
  --stage-dir <dir>   展开产物目录（默认 tmp/package/harness-agent-<platform>-<arch>）
  --python <ver>      指定 Python 版本（默认复用 agent/.venv 或 uv 托管 >=3.11 Python）
  --no-archive        仅生成展开目录，不打压缩包
  --no-smoke          跳过打包后 ACP initialize 冒烟测试`)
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

function writeLaunchers(stageDir, meta) {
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
exec "$DIR/python/bin/python3" -I -m harness_agent "$@"
`,
    "utf8",
  )
  if (process.platform !== "win32") chmodSync(posixLauncher, 0o755)

  const winLauncher = join(binDir, "harness-agent.cmd")
  writeFileSync(
    winLauncher,
    `@echo off\r\nsetlocal\r\nset "DIR=%~dp0.."\r\nset "PYTHONNOUSERSITE=1"\r\nset "PYTHONUTF8=1"\r\n"%DIR%\\python\\python.exe" -I -m harness_agent %*\r\n`,
    "utf8",
  )

  writeFileSync(join(stageDir, "bundle-manifest.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8")
}

async function runAcpSmoke(executable, args, envOverrides) {
  const scratch = mkdtempSync(join(tmpdir(), "wb-agent-smoke-"))
  const homeDir = join(scratch, "home")
  const workspaceDir = join(scratch, "workspace")
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })

  const cleanEnv = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    PATH: "",
    ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.platform === "win32" && process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}),
    ...envOverrides,
  }

  try {
    await new Promise((resolveSmoke, rejectSmoke) => {
      const child = spawn(executable, args, {
        cwd: workspaceDir,
        env: cleanEnv,
        stdio: ["pipe", "pipe", "pipe"],
      })
      let stdoutBuf = ""
      let stderrBuf = ""
      const timer = setTimeout(() => {
        child.kill("SIGKILL")
        rejectSmoke(new Error(`Agent ACP 冒烟超时 (30s)。stderr: ${stderrBuf}`))
      }, 30_000)

      const finish = (err) => {
        clearTimeout(timer)
        try { child.kill("SIGTERM") } catch { /* ignore */ }
        setTimeout(() => {
          try { if (child.exitCode === null) child.kill("SIGKILL") } catch { /* ignore */ }
        }, 500)
        if (err) rejectSmoke(err)
        else resolveSmoke()
      }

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
    rmSync(scratch, { recursive: true, force: true })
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
  const version = readRepoVersion()
  const platform = process.platform
  const arch = process.arch
  const stageDir = resolve(
    rawOptions.stageDir || join(REPO_ROOT, "tmp", "package", `harness-agent-${platform}-${arch}`),
  )
  const outDir = resolve(rawOptions.outDir || join(REPO_ROOT, "release", "agent"))
  const spec = detectPreferredPythonSpec(rawOptions.pythonVersion)
  const standalonePython = findManagedStandalonePython(spec)
  const standaloneInfo = inspectPython(standalonePython)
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
    writeLaunchers(stageDir, manifest)

    if (!rawOptions.noSmoke) {
      console.log(`[package-agent] 验证可重定位包在 PATH='' 与隔离 HOME 下的 ACP initialize 握手...`)
      const smokePython = isWin
        ? join(stageDir, "python", "python.exe")
        : join(stageDir, "python", "bin", "python3")
      await runAcpSmoke(smokePython, ["-I", "-m", "harness_agent", "acp"], {
        PYTHONNOUSERSITE: "1",
        PYTHONUTF8: "1",
      })
      if (!isWin) {
        await runAcpSmoke(join(stageDir, "bin", "harness-agent"), ["acp"], {})
      }
      console.log(`[package-agent] ACP 隔离冒烟通过。`)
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
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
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
