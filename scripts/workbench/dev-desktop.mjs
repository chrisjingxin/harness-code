/**
 * 【功能定义】桌面正式开发/预览统一启动器：
 * - 按需构建 4 个共享 workspace 包并生成原生主题色表；
 * - 直接调用 `electron-vite`（消除嵌套 `npm` 导致的 `--user-data-dir` 参数丢失）；
 * - 以独立进程组管理 Vite 与 Electron，确保正常退出、崩溃、取消或信号中止后无残留进程。
 */
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { buildElectronViteCliArgs, spawnManagedProcess } from "./electron-runner.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const desktop = join(root, "desktop")
const WORKSPACE_DEPS = [
  "@workbench/collaboration-client",
  "@workbench/acp-runtime",
  "@workbench/harness-acp",
  "@workbench/local-core",
  "@workbench/workbench-ui",
]

function parseWrapperArgs(argv) {
  let operation = "dev"
  let workspaceBuild = true
  let defaultSkipBuild = true
  const passthrough = []
  let afterSeparator = false
  for (const token of argv) {
    if (!afterSeparator && token === "--") {
      afterSeparator = true
      passthrough.push(token)
      continue
    }
    if (!afterSeparator && token === "--preview") {
      operation = "preview"
      continue
    }
    if (!afterSeparator && token === "--no-workspace-build") {
      workspaceBuild = false
      continue
    }
    if (!afterSeparator && token === "--build") {
      defaultSkipBuild = false
      continue
    }
    passthrough.push(token)
  }
  return { operation, workspaceBuild, defaultSkipBuild, passthrough }
}

const { operation, workspaceBuild, defaultSkipBuild, passthrough } = parseWrapperArgs(process.argv.slice(2))
const { cliArgs } = buildElectronViteCliArgs(operation, passthrough, {
  defaultSkipBuild: operation === "preview" && defaultSkipBuild,
})

if (workspaceBuild) {
  const npmCli = process.env.npm_execpath
  const buildArgs = ["run", "build", ...WORKSPACE_DEPS.flatMap(name => ["--workspace", name])]
  const prepare = npmCli
    ? spawnSync(process.execPath, [npmCli, ...buildArgs], { cwd: root, stdio: "inherit" })
    : spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", buildArgs, { cwd: root, stdio: "inherit" })
  if (prepare.error) throw prepare.error
  if (prepare.status !== 0) process.exit(prepare.status ?? 1)
}

if (operation === "dev") {
  const theme = spawnSync(process.execPath, [join(root, "scripts/workbench/generate-native-theme.mjs")], {
    cwd: root,
    stdio: "inherit",
  })
  if (theme.error) throw theme.error
  if (theme.status !== 0) process.exit(theme.status ?? 1)
}

// Electron 40+ 移除了 postinstall，electron-vite@4 只读 path.txt，需先触发按需下载。
createRequire(join(desktop, "package.json"))("electron")

const cli = join(root, "node_modules/electron-vite/bin/electron-vite.js")
const managed = spawnManagedProcess(process.execPath, [cli, ...cliArgs], {
  cwd: desktop,
  env: { ...process.env },
  stdio: "inherit",
  trapParentSignals: true,
})

try {
  const result = await managed.wait()
  if (result.reason === "SIGINT" || result.reason === "SIGTERM" || result.reason === "SIGHUP") {
    process.exitCode = result.code ?? 0
  } else {
    process.exitCode = result.code ?? (result.signal ? 1 : 0)
  }
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
