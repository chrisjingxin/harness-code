/** 独立预览编排：先构建公开包，再用同一桌面安全配置启动专用产物。 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnManagedProcess } from "./electron-runner.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const desktop = join(root, "desktop")
const [previewId, operation] = process.argv.slice(2)
// 每个目标对应仓库内固定的构建配置，不接受用户传入的目录或页面地址。
const configs = {
  hc205: "electron.vite.preview.config.ts",
  hc206: "electron.vite.hc206-preview.config.ts",
  hc207: "electron.vite.hc207-preview.config.ts",
  hc217: "electron.vite.hc217-preview.config.ts",
  hc218: "electron.vite.hc218-preview.config.ts",
}
if (!Object.hasOwn(configs, previewId)) throw new Error(`预览目标只支持 ${Object.keys(configs).join("、")}`)
if (!["dev", "build", "preview"].includes(operation)) throw new Error("预览命令只支持 dev、build 或 preview")
const outputName = `${previewId}-ui-preview`
const output = join(root, "tmp", outputName)
const marker = join(output, `.${previewId}-preview-output`)
if (existsSync(output) && (!existsSync(marker) || readFileSync(marker, "utf8") !== `${outputName}\n`)) {
  throw new Error("预览输出目录已存在且不属于本预览，请保留现场并选择其他目录")
}
mkdirSync(output, { recursive: true })
writeFileSync(marker, `${outputName}\n`)
// Electron 必须将本目录的 main 产物按 ESM 加载，而非沿用根 package.json 的默认类型。
writeFileSync(join(output, "package.json"), JSON.stringify({ private: true, type: "module", main: "main/index.js" }) + "\n")

const npmCli = process.env.npm_execpath
if (!npmCli) throw new Error("请通过 npm 脚本运行预览，以确定当前 npm 入口")
const prepare = spawnSync(
  process.execPath,
  [npmCli, "run", "build", "--workspace", "@workbench/collaboration-client", "--workspace", "@workbench/acp-runtime", "--workspace", "@workbench/harness-acp", "--workspace", "@workbench/workbench-ui"],
  { cwd: root, stdio: "inherit" },
)
if (prepare.error) throw prepare.error
if (prepare.status !== 0) process.exit(prepare.status ?? 1)
const theme = spawnSync(process.execPath, [join(root, "scripts/workbench/generate-native-theme.mjs")], { cwd: root, stdio: "inherit" })
if (theme.error) throw theme.error
if (theme.status !== 0) process.exit(theme.status ?? 1)

const cli = join(root, "node_modules/electron-vite/bin/electron-vite.js")
const config = join(desktop, configs[previewId])
const args = operation === "dev" ? [] : [operation]
args.push("--config", config)
if (operation !== "build") {
  // Electron 40+ 移除了 postinstall，electron-vite@4 只读 path.txt，需先触发按需下载。
  createRequire(join(desktop, "package.json"))("electron")
  args.push("--entry", output)
}
const env = { ...process.env }
// 避免继承生产服务地址、任意入口和禁用 sandbox 的调试设置。
for (const key of ["WORKBENCH_SERVICE_ORIGIN", "WORKBENCH_UI_PREVIEW_DATA", "ELECTRON_ENTRY", "ELECTRON_RENDERER_URL", "ELECTRON_CLI_ARGS", "ELECTRON_EXEC_PATH", "ELECTRON_RUN_AS_NODE", "NO_SANDBOX"]) delete env[key]
const previewData = operation === "build" ? null : mkdtempSync(join(tmpdir(), `${outputName}-`))
if (previewData) {
  env.WORKBENCH_UI_PREVIEW_DATA = previewData
  args.push("--", `--user-data-dir=${previewData}`)
}
const managed = spawnManagedProcess(process.execPath, [cli, ...args], {
  cwd: desktop,
  env,
  stdio: "inherit",
  trapParentSignals: true,
  // 等整组（electron-vite 与 Electron）全部退出后再清理，防止 Chromium 退出时重新写入会话文件。
  onCleanup: () => { if (previewData) rmSync(previewData, { recursive: true, force: true }) },
})
try {
  const result = await managed.wait()
  process.exitCode = result.code ?? (result.signal ? 1 : 0)
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
