/**
 * Harness Agent 启动入口探测。
 *
 * 【功能定义】基于 `@workbench/acp-runtime` 公共路径探测工具，按优先级定位随应用分发的独立运行包、
 * 顶层 `agent/.venv`（含 Git worktree 主仓库回溯）、当前激活虚拟环境或 `PATH` 中的 `harness-agent` 可执行入口。
 * 【协作边界】只检查可执行权限与 Python 入口存在性，绝不通过 shell 启动或修改任何用户文件。
 */
import { existsSync, readdirSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  ancestorDirs,
  buildAugmentedGuiPath,
  findInPath,
  isExecutableFile,
  resolveGitMainWorktreeRoot,
  type AcpAgentDiscoveryOptions,
  type AcpAgentResolution,
} from "@workbench/acp-runtime"

function resolveSafeHome(env: Readonly<Record<string, string | undefined>>, override?: string): string {
  if (override?.trim()) return override.trim()
  if (env.HOME?.trim()) return env.HOME.trim()
  if (env.USERPROFILE?.trim()) return env.USERPROFILE.trim()
  try {
    return userInfo().homedir || homedir()
  } catch {
    return homedir()
  }
}

function hasBundledPythonEntry(bundleDir: string, isWin: boolean): boolean {
  if (existsSync(join(bundleDir, "bundle-manifest.json"))) return true
  if (isWin) {
    return existsSync(join(bundleDir, "python", "Lib", "site-packages", "harness_agent", "__main__.py"))
  }
  const libDir = join(bundleDir, "python", "lib")
  if (!existsSync(libDir)) return false
  try {
    for (const entry of readdirSync(libDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("python")) continue
      if (existsSync(join(libDir, entry.name, "site-packages", "harness_agent", "__main__.py"))) {
        return true
      }
    }
  } catch {
    return false
  }
  return false
}

/**
 * 探测随桌面或 Web 安装器一起分发的可重定位 Harness Agent 运行包。
 * 在 Windows 上优先直接启动原生 `python.exe`（Node >= 22 禁止无 shell 直接 spawn `.cmd`）。
 */
function findBundledHarnessCommand(
  bundleDir: string,
  env: Readonly<Record<string, string | undefined>>,
  augmentedPath: string,
): AcpAgentResolution | undefined {
  const isWin = process.platform === "win32"
  const pythonCandidates = isWin
    ? [join(bundleDir, "python", "python.exe")]
    : [join(bundleDir, "python", "bin", "python3"), join(bundleDir, "python", "bin", "python")]

  if (hasBundledPythonEntry(bundleDir, isWin)) {
    for (const pythonExe of pythonCandidates) {
      if (!isExecutableFile(pythonExe)) continue
      return {
        available: true,
        source: "bundled",
        command: {
          executable: pythonExe,
          args: ["-I", "-m", "harness_agent", "acp"],
          env: {
            ...env,
            PATH: augmentedPath,
            PYTHONNOUSERSITE: "1",
            PYTHONUTF8: "1",
          },
        },
      }
    }
  }

  const nativeBin = join(bundleDir, "bin", isWin ? "harness-agent.exe" : "harness-agent")
  if (isExecutableFile(nativeBin)) {
    return {
      available: true,
      source: "bundled",
      command: { executable: nativeBin, args: ["acp"], env: { ...env, PATH: augmentedPath } },
    }
  }
  return undefined
}

function findVenvCommand(
  venvRoot: string,
  agentPkgDir: string,
  env: Readonly<Record<string, string | undefined>>,
  augmentedPath: string,
): AcpAgentResolution | undefined {
  const isWin = process.platform === "win32"
  const venvBin = join(venvRoot, isWin ? "Scripts" : "bin")
  const cli = join(venvBin, isWin ? "harness-agent.exe" : "harness-agent")
  // 注意：不可对虚拟环境内可执行文件做 realpathSync，避免 Python 丢失同目录的 pyvenv.cfg 依赖定位。
  if (isExecutableFile(cli)) {
    return {
      available: true,
      source: "venv-cli",
      command: { executable: cli, args: ["acp"], env: { ...env, PATH: augmentedPath } },
    }
  }
  const agentMain = join(agentPkgDir, "harness_agent", "__main__.py")
  if (!existsSync(agentMain)) return undefined
  const pyNames = isWin ? ["python.exe", "python3.exe"] : ["python3", "python"]
  for (const pyName of pyNames) {
    const python = join(venvBin, pyName)
    if (!isExecutableFile(python)) continue
    return {
      available: true,
      source: "venv-python",
      command: {
        executable: python,
        args: ["-m", "harness_agent", "acp"],
        env: {
          ...env,
          PATH: augmentedPath,
          PYTHONSAFEPATH: "1",
          PYTHONPATH: agentPkgDir,
        },
      },
    }
  }
  return undefined
}

/**
 * 探测本机 Harness ACP Agent 启动命令。
 * 优先级：内嵌/已安装运行包 → 仓库 `agent/.venv` → 当前激活的 `VIRTUAL_ENV` → PATH 中的 `harness-agent`。
 */
export function resolveHarnessCommand(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: AcpAgentDiscoveryOptions = {},
): AcpAgentResolution {
  const isWin = process.platform === "win32"
  const augmentedPath = buildAugmentedGuiPath(env, options)
  const moduleDir = dirname(fileURLToPath(import.meta.url))

  if (options.includeBundled !== false) {
    const bundledCandidates: string[] = []
    const envBundledDir = env.HARNESS_BUNDLED_AGENT_DIR?.trim()
    if (envBundledDir) bundledCandidates.push(envBundledDir)
    for (const dir of options.bundledAgentDirs ?? []) {
      const trimmed = dir.trim()
      if (trimmed) bundledCandidates.push(trimmed)
    }
    const resourcesPath = (process as { resourcesPath?: string }).resourcesPath?.trim()
    if (resourcesPath) bundledCandidates.push(join(resourcesPath, "harness-agent"))
    bundledCandidates.push(resolve(moduleDir, "../agent"))
    if (options.includeDefaultGuiPath !== false) {
      const home = resolveSafeHome(env, options.homeDir ?? options.userHomeDir)
      if (isWin && env.LOCALAPPDATA?.trim()) {
        bundledCandidates.push(join(env.LOCALAPPDATA.trim(), "HarnessWorkbench", "agent"))
      }
      if (home) {
        bundledCandidates.push(join(home, ".harness-workbench", "agent"))
      }
    }
    for (const candidate of bundledCandidates) {
      const found = findBundledHarnessCommand(candidate, env, augmentedPath)
      if (found) return found
    }
  }

  const seeds = options.searchFrom ?? [moduleDir, process.cwd()]
  const baseRoots = seeds.flatMap(entry => ancestorDirs(entry))
  const roots = new Set<string>(baseRoots)
  for (const seed of seeds) {
    const mainRoot = resolveGitMainWorktreeRoot(seed)
    if (mainRoot) {
      for (const candidate of ancestorDirs(mainRoot)) roots.add(candidate)
    }
  }

  for (const root of roots) {
    // 跳过已退役的 `packages/agent` 残留目录，避免压过仓库顶层 `agent/.venv`。
    if (basename(root) === "packages" && existsSync(join(dirname(root), "agent"))) continue
    const agentDir = join(root, "agent")
    const found = findVenvCommand(join(agentDir, ".venv"), agentDir, env, augmentedPath)
    if (found) return found
  }

  const activeVenv = env.VIRTUAL_ENV?.trim()
  if (activeVenv) {
    for (const root of roots) {
      const found = findVenvCommand(activeVenv, join(root, "agent"), env, augmentedPath)
      if (found) return found
    }
  }

  const pathBin = findInPath(
    isWin ? ["harness-agent.exe", "harness-agent.cmd", "harness.exe"] : ["harness-agent", "harness"],
    augmentedPath,
  )
  if (pathBin) {
    return {
      available: true,
      source: "path",
      command: { executable: pathBin, args: ["acp"], env: { ...env, PATH: augmentedPath } },
    }
  }

  return {
    available: false,
    reason: "未检测到本机 Harness Agent（请准备 agent/.venv 或将 harness-agent 加入 PATH）。",
  }
}
