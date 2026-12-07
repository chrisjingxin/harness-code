/**
 * 【功能定义】Web 个人工作台统一开发启动器：
 * - 按需构建共享工作区包并编译 `@workbench/web` 服务端；
 * - 并行拉起本地 HTTP+SSE API 服务与 Vite 前端开发服务器，退出或收到终止信号时清理子进程。
 */
import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = join(root, "web")
const WORKSPACE_DEPS = [
  "@workbench/acp-runtime",
  "@workbench/harness-acp",
  "@workbench/local-core",
  "@workbench/workbench-ui",
]

const argv = process.argv.slice(2)
const skipWorkspaceBuild = argv.includes("--no-workspace-build")
const passArgs = argv.filter(arg => arg !== "--no-workspace-build")
const apiPort = process.env.WORKBENCH_WEB_API_PORT ?? "4319"
const vitePort = process.env.WORKBENCH_WEB_PORT ?? "5173"
const devToken = process.env.WORKBENCH_WEB_TOKEN?.trim() || randomBytes(32).toString("hex")

if (!skipWorkspaceBuild) {
  const npmCli = process.env.npm_execpath
  const buildArgs = ["run", "build", ...WORKSPACE_DEPS.flatMap(name => ["--workspace", name])]
  const prepare = npmCli
    ? spawnSync(process.execPath, [npmCli, ...buildArgs], { cwd: root, stdio: "inherit" })
    : spawnSync("npm", buildArgs, { cwd: root, stdio: "inherit", shell: process.platform === "win32" })
  if (prepare.status !== 0) process.exit(prepare.status ?? 1)
}

const serverBuildArgs = ["run", "build:server", "--workspace", "@workbench/web"]
const npmCli = process.env.npm_execpath
const serverPrep = npmCli
  ? spawnSync(process.execPath, [npmCli, ...serverBuildArgs], { cwd: root, stdio: "inherit" })
  : spawnSync("npm", serverBuildArgs, { cwd: root, stdio: "inherit", shell: process.platform === "win32" })
if (serverPrep.status !== 0) process.exit(serverPrep.status ?? 1)

const children = []
let closing = false

const shutdown = (code = 0) => {
  if (closing) return
  closing = true
  for (const child of children) {
    if (!child.killed) {
      try { child.kill("SIGTERM") } catch { /* ignore */ }
    }
  }
  setTimeout(() => process.exit(code), 150)
}

const apiChild = spawn(
  process.execPath,
  [join(webDir, "dist/server/cli.js"), "--port", apiPort, "--no-open", ...passArgs],
  {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      WORKBENCH_WEB_TOKEN: devToken,
      WORKBENCH_WEB_ALLOWED_ORIGINS: `http://127.0.0.1:${vitePort},http://localhost:${vitePort}`,
    },
  },
)
children.push(apiChild)

const viteChild = spawn(
  process.execPath,
  [join(root, "node_modules/vite/bin/vite.js"), "--config", join(webDir, "vite.config.ts"), "--port", vitePort],
  {
    cwd: webDir,
    stdio: "inherit",
    env: { ...process.env, WORKBENCH_WEB_API_PORT: apiPort },
  },
)
children.push(viteChild)

console.log(`Vite 开发前端地址（含首登令牌）：http://127.0.0.1:${vitePort}/api/bootstrap?token=${devToken}`)

apiChild.on("exit", code => { if (!closing) shutdown(code ?? 0) })
viteChild.on("exit", code => { if (!closing) shutdown(code ?? 0) })
process.on("SIGINT", () => shutdown(0))
process.on("SIGTERM", () => shutdown(0))
