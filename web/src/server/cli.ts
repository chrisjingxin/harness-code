#!/usr/bin/env node
/**
 * 【功能定义】Web 个人工作台 CLI 入口：
 * 解析 `--port`、`--data-dir`、`--origin`、`--no-open`，启动本地 HTTP+SSE 服务并在默认浏览器中打开个人工作台。
 */
import { spawn } from "node:child_process"
import { startWebServer } from "./http-server.js"

type CliArgs = {
  port: number
  dataDir?: string
  serviceOrigin?: string
  noOpen: boolean
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    port: Number(process.env.WORKBENCH_WEB_API_PORT ?? "4319") || 4319,
    noOpen: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!
    if (token === "--no-open") {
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

function openBrowser(targetUrl: string): void {
  const platform = process.platform
  const command = platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open"
  const cmdArgs = platform === "win32" ? ["/c", "start", "", targetUrl] : [targetUrl]
  try {
    const child = spawn(command, cmdArgs, { detached: true, stdio: "ignore" })
    child.unref()
  } catch {
    // 浏览器拉起失败不影响服务继续监听，终端已打印 bootstrapUrl。
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const allowedOrigins = (process.env.WORKBENCH_WEB_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean)
  const handle = await startWebServer({
    port: args.port,
    dataDir: args.dataDir,
    serviceOrigin: args.serviceOrigin,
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

void main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
