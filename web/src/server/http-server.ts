/**
 * 【功能定义】Web 个人工作台本地 HTTP + SSE 服务装配入口：
 * - 持有数据目录进程独占锁、装配 `@workbench/local-core` 存储/目录/执行协调器与 `@workbench/harness-acp` 默认运行时；
 * - 提供 `/api/health`、`/api/bootstrap`（`/?token=...` Cookie 交换）、`/api/rpc`、`/api/events` 与构建产物静态托管。
 */
import { spawn } from "node:child_process"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { existsSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { harnessAcpDescriptor, harnessMetaAdapter, resolveHarnessTraceRootDir } from "@workbench/harness-acp"
import {
  acquireDataDirLock,
  createLocalExecutionCoordinator,
  createLocalExecutionRuntime,
  createLocalFsBrowser,
  createPersonalRpcDispatcher,
  decodePersonalRpcJson,
  encodePersonalRpcJson,
  LocalConversationStore,
  LocalDirectoryService,
  LocalImageStore,
  LocalTraceService,
  PersonalStore,
  type PersonalRpcMethod,
  type PersonalServerEvent,
} from "@workbench/local-core"
import { WebPersonalAuthService } from "./auth.js"
import {
  buildSessionCookie,
  extractSessionToken,
  generateSessionToken,
  hasValidRpcHeader,
  isAllowedLocalHost,
  isAllowedOrigin,
  normalizeOrigin,
  verifyToken,
} from "./security.js"

const MAX_RPC_BODY_BYTES = 20 * 1024 * 1024

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
}

export interface WebServerOptions {
  readonly port?: number
  readonly host?: string
  readonly dataDir?: string
  readonly serviceOrigin?: string
  readonly clientDistDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly token?: string
  readonly allowedOrigins?: readonly string[]
}

export interface WebServerHandle {
  readonly url: string
  readonly bootstrapUrl: string
  readonly token: string
  readonly port: number
  readonly dataDir: string
  close(): Promise<void>
}

export function defaultClientDistDir(moduleDir = resolve(fileURLToPath(import.meta.url), "..")): string {
  const candidates = [
    resolve(moduleDir, "client"),
    resolve(moduleDir, "../client"),
    resolve(moduleDir, "../../dist/client"),
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, "index.html"))) return dir
  }
  return resolve(moduleDir, "../../dist/client")
}

function writeJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const encoded = JSON.stringify(encodePersonalRpcJson(body))
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  })
  res.end(encoded)
}

async function revealLocalDirectory(targetPath: string): Promise<string> {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open"
  return await new Promise<string>(resolveReveal => {
    const child = spawn(cmd, [targetPath], { detached: true, stdio: "ignore" })
    child.once("error", err => resolveReveal(err.message))
    child.once("spawn", () => {
      child.unref()
      resolveReveal("")
    })
  })
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk
    total += buf.length
    if (total > MAX_RPC_BODY_BYTES) {
      throw Object.assign(new Error("请求体超过 20 MiB 上限。"), { statusCode: 413 })
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString("utf8")
  if (!raw.trim()) return {}
  return JSON.parse(raw) as unknown
}

export async function startWebServer(options: WebServerOptions = {}): Promise<WebServerHandle> {
  const host = options.host ?? "127.0.0.1"
  const requestedPort = options.port ?? 4319
  const dataDir = resolve(options.dataDir ?? join(homedir(), ".workbench-web"))
  const env = options.env ?? process.env
  const serviceOrigin = options.serviceOrigin?.trim() || env.WORKBENCH_SERVICE_ORIGIN?.trim() || undefined
  const token = options.token ?? generateSessionToken()
  const clientDistDir = resolve(options.clientDistDir ?? defaultClientDistDir())
  const originKey = serviceOrigin || "local-personal-web"

  const lock = await acquireDataDirLock(dataDir, "workbench-web")
  let runtime: ReturnType<typeof createLocalExecutionRuntime> | undefined
  let coordinator: ReturnType<typeof createLocalExecutionCoordinator> | undefined

  try {
    const authService = new WebPersonalAuthService({ dataDir, serviceOrigin, env })
    await authService.init()

    const localConversations = new LocalConversationStore(join(dataDir, "local-conversations"), originKey)
    const personal = new PersonalStore(authService, originKey, join(dataDir, "personal"), localConversations)
    const localDirectory = new LocalDirectoryService(() => authService.personalIdentity()?.accountId ?? null)
    const images = new LocalImageStore(join(dataDir, "local-images"))
    const fsBrowser = createLocalFsBrowser()
    const traceService = new LocalTraceService({
      traceRootDir: resolveHarnessTraceRootDir(env),
      identity: authService,
      localConversations,
    })

    const sseClients = new Set<ServerResponse>()
    const broadcastEvent = (event: PersonalServerEvent): void => {
      const line = `data: ${JSON.stringify(encodePersonalRpcJson(event))}\n\n`
      for (const client of [...sseClients]) {
        if (client.destroyed || client.writableEnded) {
          sseClients.delete(client)
          continue
        }
        client.write(line)
      }
    }

    let alive = true
    const sink = {
      isAlive: () => alive,
      publish: (notice: Parameters<typeof broadcastEvent>[0]["payload"]) => {
        broadcastEvent({ event: "localExecution:notice", payload: notice } as PersonalServerEvent)
      },
    }

    runtime = createLocalExecutionRuntime(env, dataDir, {
      descriptors: [harnessAcpDescriptor],
      modelAuth: authService,
    })

    coordinator = createLocalExecutionCoordinator(
      sink,
      authService,
      null,
      runtime.localExecution,
      {
        origin: originKey,
        grantsDir: join(dataDir, "grants"),
        checkpointsDir: join(dataDir, "checkpoints"),
        images,
        personal,
        localConversations,
        metaAdapter: harnessMetaAdapter,
      },
    )

    const stopAuthSub = authService.onStateChanged(state => {
      broadcastEvent({ event: "auth:state", payload: state })
    })
    const stopConvSub = localConversations.subscribeChanges(({ conversationId }) => {
      broadcastEvent({ event: "localConversations:changed", payload: { conversationId } })
    })
    const stopTraceSub = traceService.subscribe(payload => {
      broadcastEvent({ event: "trace:updated", payload })
    })

    const dispatch = createPersonalRpcDispatcher({
      auth: authService,
      identity: authService,
      localConversations,
      localExecution: coordinator,
      localDirectory,
      personal,
      fsBrowser,
      trace: traceService,
      revealPath: revealLocalDirectory,
    })

    const allowedOrigins = new Set<string>()
    for (const raw of options.allowedOrigins ?? []) {
      const normalized = normalizeOrigin(raw)
      if (normalized) allowedOrigins.add(normalized)
    }

    const serveStatic = async (pathname: string, res: ServerResponse): Promise<void> => {
      if (!existsSync(clientDistDir)) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
        res.end("Web client assets are not built. Run `npm --workspace @workbench/web run build` or `npm run dev:web`.")
        return
      }
      const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "")
      const candidate = resolve(clientDistDir, relativePath)
      const safePath = candidate.startsWith(`${clientDistDir}/`) || candidate === clientDistDir ? candidate : null
      let targetPath = safePath
      if (targetPath) {
        const info = await stat(targetPath).catch(() => null)
        if (!info || !info.isFile()) targetPath = null
      }
      if (!targetPath) {
        // SPA history fallback仅限非 /api 路径
        const indexHtml = join(clientDistDir, "index.html")
        const info = await stat(indexHtml).catch(() => null)
        if (!info || !info.isFile()) {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
          res.end("index.html not found")
          return
        }
        targetPath = indexHtml
      }
      const bytes = await readFile(targetPath)
      const mime = MIME_TYPES[extname(targetPath).toLowerCase()] ?? "application/octet-stream"
      res.writeHead(200, {
        "content-type": mime,
        "cache-control": targetPath.endsWith("index.html") ? "no-cache" : "public, max-age=31536000, immutable",
      })
      res.end(bytes)
    }

    const server = createServer(async (req, res) => {
      if (!isAllowedLocalHost(req.headers.host) || !isAllowedOrigin(req.headers.origin, allowedOrigins)) {
        writeJson(res, 403, { ok: false, error: { code: "PERMISSION_DENIED", message: "拒绝非本机或跨端口来源请求。" } })
        return
      }

      const requestUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? `${host}:${requestedPort}`}`)
      const { pathname } = requestUrl

      if (req.method === "GET" && pathname === "/api/health") {
        writeJson(res, 200, {
          ok: true,
          mode: "personal-web",
          defaultProvider: harnessAcpDescriptor.id,
        })
        return
      }

      if (req.method === "GET" && (pathname === "/" || pathname === "/api/bootstrap") && requestUrl.searchParams.has("token")) {
        const supplied = requestUrl.searchParams.get("token")
        if (!verifyToken(supplied, token)) {
          writeJson(res, 401, { ok: false, error: { code: "AUTHENTICATION_REQUIRED", message: "启动令牌无效。" } })
          return
        }
        res.writeHead(302, {
          "set-cookie": buildSessionCookie(token),
          location: "/",
          "cache-control": "no-store",
        })
        res.end()
        return
      }

      if (pathname === "/api/events" && req.method === "GET") {
        if (!verifyToken(extractSessionToken(req), token)) {
          writeJson(res, 401, { ok: false, error: { code: "AUTHENTICATION_REQUIRED", message: "会话未认证。" } })
          return
        }
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        })
        sseClients.add(res)
        req.on("close", () => {
          sseClients.delete(res)
        })
        const currentAuth = await authService.getState()
        if (currentAuth.ok) {
          const initialFrame: PersonalServerEvent = { event: "auth:state", payload: currentAuth.value }
          res.write(`data: ${JSON.stringify(encodePersonalRpcJson(initialFrame))}\n\n`)
        }
        return
      }

      if (pathname === "/api/rpc" && req.method === "POST") {
        if (!hasValidRpcHeader(req)) {
          writeJson(res, 403, { ok: false, error: { code: "PERMISSION_DENIED", message: "缺少必需的 RPC 来源校验头。" } })
          return
        }
        if (!verifyToken(extractSessionToken(req), token)) {
          writeJson(res, 401, { ok: false, error: { code: "AUTHENTICATION_REQUIRED", message: "会话未认证。" } })
          return
        }
        try {
          const rawBody = await readJsonBody(req)
          const body = decodePersonalRpcJson(rawBody) as { method?: unknown; params?: unknown }
          if (typeof body !== "object" || body === null || typeof body.method !== "string") {
            writeJson(res, 400, { ok: false, error: { code: "INVALID_REQUEST", message: "RPC 请求必须包含 method 字段。" } })
            return
          }
          const result = await dispatch(body.method as PersonalRpcMethod, body.params as never)
          writeJson(res, 200, result)
        } catch (error) {
          const status = typeof (error as { statusCode?: unknown })?.statusCode === "number"
            ? (error as { statusCode: number }).statusCode
            : 400
          writeJson(res, status, {
            ok: false,
            error: {
              code: "INVALID_REQUEST",
              message: error instanceof Error ? error.message : "请求解析失败。",
            },
          })
        }
        return
      }

      if (pathname.startsWith("/api/")) {
        writeJson(res, 404, { ok: false, error: { code: "RESOURCE_NOT_FOUND", message: "未知接口路径。" } })
        return
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "content-type": "text/plain; charset=utf-8" })
        res.end("Method Not Allowed")
        return
      }

      await serveStatic(pathname, res)
    })

    const heartbeat = setInterval(() => {
      for (const client of [...sseClients]) {
        if (client.destroyed || client.writableEnded) {
          sseClients.delete(client)
          continue
        }
        client.write(": keepalive\n\n")
      }
    }, 25_000)
    heartbeat.unref()

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen)
      server.listen(requestedPort, host, () => {
        server.off("error", rejectListen)
        const addr = server.address()
        const listenPort = typeof addr === "object" && addr ? addr.port : requestedPort
        allowedOrigins.add(`http://${host}:${listenPort}`)
        allowedOrigins.add(`http://127.0.0.1:${listenPort}`)
        allowedOrigins.add(`http://localhost:${listenPort}`)
        allowedOrigins.add(`http://[::1]:${listenPort}`)
        resolveListen()
      })
    })

    const address = server.address()
    const boundPort = typeof address === "object" && address ? address.port : requestedPort
    const baseUrl = `http://${host}:${boundPort}`
    const bootstrapUrl = `${baseUrl}/?token=${token}`

    let closed = false
    return {
      url: baseUrl,
      bootstrapUrl,
      token,
      port: boundPort,
      dataDir,
      async close(): Promise<void> {
        if (closed) return
        closed = true
        alive = false
        clearInterval(heartbeat)
        stopAuthSub()
        stopConvSub()
        stopTraceSub()
        traceService.close()
        for (const client of [...sseClients]) {
          try { client.end() } catch { /* ignore */ }
        }
        sseClients.clear()
        await new Promise<void>(resolveClose => {
          server.closeAllConnections?.()
          server.close(() => resolveClose())
        })
        await coordinator?.dispose().catch(() => {})
        await runtime?.dispose().catch(() => {})
        await lock.release()
      },
    }
  } catch (error) {
    await coordinator?.dispose().catch(() => {})
    await runtime?.dispose().catch(() => {})
    await lock.release().catch(() => {})
    throw error
  }
}
