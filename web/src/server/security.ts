/**
 * 【功能定义】本地 Web 工作台边界安全守卫：
 * 1. 生成一次性启动令牌，经 `/?token=...` 或 `/api/bootstrap?token=...` 换取 `HttpOnly; SameSite=Strict` 会话 Cookie；
 * 2. 校验本机回环 `Host` 与同源 `Origin`，阻断 DNS 重绑定与跨站请求伪造（CSRF）。
 */
import { randomBytes, timingSafeEqual } from "node:crypto"
import type { IncomingMessage } from "node:http"

export const SESSION_COOKIE_NAME = "wb_personal_session"
export const RPC_HEADER_NAME = "x-workbench-rpc"
export const RPC_HEADER_VALUE = "1"

const LOCAL_HOST_PATTERN = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i

export function generateSessionToken(): string {
  return randomBytes(32).toString("hex")
}

export function isAllowedLocalHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false
  return LOCAL_HOST_PATTERN.test(hostHeader.trim())
}

export function normalizeOrigin(raw: string | undefined): string | null {
  if (!raw) return null
  try {
    return new URL(raw.trim()).origin
  } catch {
    return null
  }
}

export function isAllowedOrigin(
  originHeader: string | undefined,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  if (!originHeader) return true
  const normalized = normalizeOrigin(originHeader)
  return normalized !== null && allowedOrigins.has(normalized)
}

export function hasValidRpcHeader(req: IncomingMessage): boolean {
  const value = req.headers[RPC_HEADER_NAME]
  return typeof value === "string" && value.trim() === RPC_HEADER_VALUE
}

export function verifyToken(candidate: string | undefined | null, expected: string): boolean {
  if (!candidate || !expected) return false
  const a = Buffer.from(candidate, "utf8")
  const b = Buffer.from(expected, "utf8")
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {}
  if (!cookieHeader) return cookies
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=")
    if (eq <= 0) continue
    const key = part.slice(0, eq).trim()
    const val = part.slice(eq + 1).trim()
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val)
      } catch {
        cookies[key] = val
      }
    }
  }
  return cookies
}

export function extractSessionToken(req: IncomingMessage): string | null {
  const authHeader = req.headers.authorization
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const bearer = authHeader.slice(7).trim()
    if (bearer) return bearer
  }
  const cookies = parseCookieHeader(req.headers.cookie)
  return cookies[SESSION_COOKIE_NAME] ?? null
}

export function buildSessionCookie(token: string): string {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`
}
