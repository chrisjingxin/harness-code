#!/usr/bin/env node
/**
 * 【功能定义】Web 个人工作台 CLI 入口：
 * 解析 `--port`、`--data-dir`、`--origin`、`--no-open`、`--help`、`--version`，
 * 支持从已安装目录/用户目录读取默认 `config.json`，启动本地 HTTP+SSE 服务并在默认浏览器中打开个人工作台。
 */
import { spawn } from "node:child_process"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { startWebServer } from "./http-server.js"

type CliArgs = {
  port: number
  dataDir?: string
  serviceOrigin?: string
  noOpen: boolean
  help: boolean
  version: boolean
}

function normalizeHttpOrigin(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim().replace(/\/+$/, "")
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined
    return trimmed
  } catch {
    return undefined
  }
}

/**
 * 读取已安装 Web 工作台的默认 `config.json` 中的 `serviceOrigin`。
 * 查找顺序：`WORKBENCH_WEB_CONFIG_PATH` → `<moduleDir>/../config.json` → 标准用户安装目录 `config.json`。
 */
export function resolveInstalledServiceOrigin(
  env: Readonly<Record<string, string | undefined>> = process.env,
  moduleDir: string = dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  const candidates: string[] = []
  if (env.WORKBENCH_WEB_CONFIG_PATH?.trim()) {
    candidates.push(resolve(env.WORKBENCH_WEB_CONFIG_PATH.trim()))
  }
  candidates.push(resolve(moduleDir, "../config.json"))
  if (process.platform === "win32" && env.LOCALAPPDATA?.trim()) {
    candidates.push(join(env.LOCALAPPDATA.trim(), "HarnessWorkbench", "config.json"))
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  if (home) {
    candidates.push(join(home, ".harness-workbench", "config.json"))
  }

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { serviceOrigin?: unknown }
      const origin = normalizeHttpOrigin(parsed?.serviceOrigin)
      if (origin) return origin
    } catch {
      continue
    }
  }
  return undefined
}

function resolvePackageVersion(moduleDir: string): string {
  for (const candidate of [
    resolve(moduleDir, "package.json"),
    resolve(moduleDir, "app-manifest.json"),
    resolve(moduleDir, "../../package.json"),
  ]) {
    if (!existsSync(candidate)) continue
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { version?: unknown }
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim()
      }
    } catch {
      continue
    }
  }
  return "0.0.0"
}

function printHelp(version: string): void {
  console.log(`Harness Personal Workbench Web v${version}

用法：
  harness-code [选项]

选项：
  --port <port>       监听端口（默认 4319 或 WORKBENCH_WEB_API_PORT）
  --data-dir <dir>    本机数据目录（默认 ~/.workbench-web）
  --origin <url>      协作服务端地址（默认读取 WORKBENCH_SERVICE_ORIGIN 或 config.json）
  --no-open           仅输出访问链接，不自动拉起浏览器
  -v, --version       打印版本号并退出
  -h, --help          显示帮助并退出`)
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    port: Number(process.env.WORKBENCH_WEB_API_PORT ?? "4319") || 4319,
    noOpen: false,
    help: false,
    version: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!
    if (token === "--help" || token === "-h") {
      args.help = true
    } else if (token === "--version" || token === "-v") {
      args.version = true
    } else if (token === "--no-open") {
      args.noOpen = true
    } else if (token === "--port" && argv[i + 1]) {
      args.port = Number(argv[i + 1])
      i += 1
    } else if (token.startsWith("--port=")) {
      args.port = Number(token.slice(7))
    } else if (token === "--data-dir" && argv[i + 1]) {
      args.dataDir = argv[i + 1]
      i += 1
    } else if (token.startsWith("--data-dir=")) {
      args.dataDir = token.slice(11)
    } else if (token === "--origin" && argv[i + 1]) {
      args.serviceOrigin = argv[i + 1]
      i += 1
    } else if (token.startsWith("--origin=")) {
      args.serviceOrigin = token.slice(9)
    }
  }
  if (!Number.isInteger(args.port) || args.port < 0 || args.port > 65535) {
    throw new Error(`无效端口：${args.port}`)
  }
  return args
}

export function openBrowser(targetUrl: string, commandOverride?: string): void {
  const platform = process.platform
  const defaultCommand =
    platform === "darwin"
      ? (existsSync("/usr/bin/open") ? "/usr/bin/open" : "open")
      : platform === "win32"
        ? (process.env.ComSpec?.trim() || "cmd")
        : "xdg-open"
  const command = commandOverride ?? defaultCommand
  const cmdArgs = platform === "win32" && !commandOverride ? ["/c", "start", "", targetUrl] : [targetUrl]
  try {
    const child = spawn(command, cmdArgs, { detached: true, stdio: "ignore" })
    child.once("error", () => {
      // 浏览器拉起失败（如 PATH 为空或无头 Linux 缺少 xdg-open）不影响服务继续监听。
    })
    child.unref()
  } catch {
    // 浏览器拉起失败不影响服务继续监听，终端已打印 bootstrapUrl。
  }
}

async function main(): Promise<void> {
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const version = resolvePackageVersion(moduleDir)
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    printHelp(version)
    return
  }
  if (args.version) {
    console.log(version)
    return
  }

  const serviceOrigin =
    normalizeHttpOrigin(args.serviceOrigin) ??
    normalizeHttpOrigin(process.env.WORKBENCH_SERVICE_ORIGIN) ??
    resolveInstalledServiceOrigin(process.env, moduleDir)

  const allowedOrigins = (process.env.WORKBENCH_WEB_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean)
  const handle = await startWebServer({
    port: args.port,
    dataDir: args.dataDir,
    serviceOrigin,
    token: process.env.WORKBENCH_WEB_TOKEN?.trim() || undefined,
    allowedOrigins,
  })

  console.log(`Harness Personal Workbench Web 已启动`)
  console.log(`访问链接（含首登令牌）：${handle.bootstrapUrl}`)
  console.log(`数据目录：${handle.dataDir}`)

  if (!args.noOpen) {
    openBrowser(handle.bootstrapUrl)
  }

  let shuttingDown = false
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    await handle.close()
    process.exit(0)
  }

  process.on("SIGINT", () => { void shutdown() })
  process.on("SIGTERM", () => { void shutdown() })
}

function isMainEntry(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry))
  } catch {
    return false
  }
}

if (isMainEntry()) {
  void main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
