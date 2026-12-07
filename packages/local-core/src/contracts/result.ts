/**
 * 【功能定义】本机核心引擎的统一错误模型与纯结果包络。
 * 【协作边界】纯 TypeScript 契约，零 Node/Electron/浏览器全局对象依赖（requestId 使用 Web Crypto）。
 */
export type LocalErrorCode =
  | "INVALID_REQUEST"
  | "AUTHENTICATION_REQUIRED"
  | "DEMO_LOGIN_REJECTED"
  | "RESOURCE_NOT_FOUND"
  | "INTERNAL_ERROR"
  | "SERVICE_UNAVAILABLE"
  | "PAYLOAD_TOO_LARGE"
  | "EXECUTION_STATE_CONFLICT"
  | "TASK_SYNC_PENDING"
  | "CONVERSATION_CONFLICT"
  | "CONVERSATION_FORBIDDEN"
  | "CONVERSATION_SHARING_STOPPED"
  | "PROJECT_NOT_SHARED"
  | "SHARE_VERSION_CONFLICT"
  | "PROJECT_ROOT_CHANGED"
  | "PROJECT_BUSY"
  | "PROJECT_PATH_INVALID"
  | "PROJECT_FILE_NOT_FOUND"
  | "PROJECT_FILE_DENIED"
  | "PROJECT_FILE_UNSUPPORTED"
  | "PROJECT_FILE_CHANGED"
  | "PROJECT_CURSOR_EXPIRED"
  | "PROJECT_LIMIT_EXCEEDED"
  | "PROJECT_GIT_UNAVAILABLE"
  | "PROJECT_GIT_ROOT_REQUIRED"
  | "PROJECT_GIT_STALE"
  | "PROJECT_READ_FAILED"
  | "NETWORK_UNAVAILABLE"
  | "TLS_ERROR"
  | "INVALID_SERVER_RESPONSE"

/** 可跨进程与 HTTP 安全序列化的结构化业务错误。 */
export interface LocalError {
  readonly code: LocalErrorCode
  readonly message: string
  readonly requestId: string
  readonly retryable: boolean
  readonly expectedSequence?: number
}

export type LocalResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: LocalError }

function nextRequestId(): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID()
  }
  return `req-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`
}

/** 构造可序列化业务错误结果；禁止携带堆栈或原生 Error 实例。 */
export function localError(code: LocalErrorCode, message: string, expectedSequence?: number): { readonly ok: false; readonly error: LocalError } {
  return {
    ok: false,
    error: {
      code,
      message,
      requestId: nextRequestId(),
      retryable: code === "NETWORK_UNAVAILABLE" || code === "SERVICE_UNAVAILABLE",
      ...(expectedSequence !== undefined ? { expectedSequence } : {}),
    },
  }
}

export function localOk<T>(value: T): { readonly ok: true; readonly value: T } {
  return { ok: true, value }
}
