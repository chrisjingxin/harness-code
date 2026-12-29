/**
 * 【功能定义】Web 客户端 HTTP POST + SSE 传输实现：
 * 实现 `PersonalRpcTransport`，复用共用二进制编解码与 `EventSource` 实时事件推送，
 * 并在会话令牌失效（HTTP 401）时停止无意义轮询重连，提示用户通过新启动链接重连。
 * 【协作边界】仅依赖浏览器原生 `fetch`/`EventSource` 与 `@workbench/local-core/contracts`。
 */
import {
  decodePersonalRpcJson,
  encodePersonalRpcJson,
  type PersonalRpcMethod,
  type PersonalRpcMethodMap,
  type PersonalRpcTransport,
  type PersonalServerEvent,
} from "@workbench/local-core/contracts"

const KNOWN_SERVER_EVENTS = new Set<PersonalServerEvent["event"]>([
  "auth:state",
  "localExecution:notice",
  "localConversations:changed",
  "trace:updated",
])

function isPersonalServerEvent(value: unknown): value is PersonalServerEvent {
  if (!value || typeof value !== "object") return false
  const eventName = (value as { readonly event?: unknown }).event
  return typeof eventName === "string" && KNOWN_SERVER_EVENTS.has(eventName as PersonalServerEvent["event"])
}

export interface WebEventSourceLike {
  onmessage: ((event: { readonly data: string }) => void) | null
  onerror: ((event: unknown) => void) | null
  close(): void
}

export interface WebRpcTransportOptions {
  readonly fetchImpl?: typeof fetch
  readonly createEventSource?: (url: string, init: { readonly withCredentials: boolean }) => WebEventSourceLike
}

export function createWebRpcTransport(options: WebRpcTransportOptions = {}): PersonalRpcTransport {
  const fetchFn = options.fetchImpl ?? ((input, init) => fetch(input, init))
  const makeEventSource: ((url: string, init: { readonly withCredentials: boolean }) => WebEventSourceLike) | undefined =
    options.createEventSource
    ?? (typeof EventSource !== "undefined"
      ? (url: string, init: { readonly withCredentials: boolean }) => new EventSource(url, init) as unknown as WebEventSourceLike
      : undefined)
  const listeners = new Set<(event: PersonalServerEvent) => void>()
  let source: WebEventSourceLike | null = null
  let sessionExpired = false
  let probingExpiry = false

  const emitEvent = (event: PersonalServerEvent) => {
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch {
        // 隔离单个订阅方异常，不影响其余界面状态更新。
      }
    }
  }

  const closeEventSource = () => {
    if (!source) return
    source.close()
    source = null
  }

  const markSessionExpired = () => {
    if (sessionExpired) return
    sessionExpired = true
    closeEventSource()
    emitEvent({ event: "auth:state", payload: { status: "signedOut", reason: "expired" } })
  }

  const ensureEventSource = () => {
    if (source || sessionExpired || !makeEventSource) return
    const nextSource = makeEventSource("/api/events", { withCredentials: true })
    source = nextSource
    nextSource.onmessage = (message: { readonly data: string }) => {
      try {
        const parsed = decodePersonalRpcJson(JSON.parse(message.data))
        if (!isPersonalServerEvent(parsed)) return
        emitEvent(parsed)
      } catch {
        // 忽略非法或心跳帧。
      }
    }
    nextSource.onerror = () => {
      if (probingExpiry || sessionExpired || source !== nextSource) return
      probingExpiry = true
      void fetchFn("/api/rpc", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "content-type": "application/json",
          "x-workbench-rpc": "1",
        },
        body: JSON.stringify({ method: "auth.getState" }),
      }).then(res => {
        if (res.status === 401) {
          markSessionExpired()
        }
      }).catch(() => {
        // 短暂网络中断时保留 EventSource 自动重连。
      }).finally(() => {
        probingExpiry = false
      })
    }
  }

  return {
    async invoke<M extends PersonalRpcMethod>(
      method: M,
      params: PersonalRpcMethodMap[M]["params"],
    ): Promise<PersonalRpcMethodMap[M]["result"]> {
      const response = await fetchFn("/api/rpc", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "content-type": "application/json",
          "x-workbench-rpc": "1",
        },
        body: JSON.stringify(encodePersonalRpcJson({ method, params })),
      })
      if (response.status === 401) {
        markSessionExpired()
      } else if (response.ok && sessionExpired) {
        sessionExpired = false
        if (listeners.size > 0) ensureEventSource()
      }
      const raw = await response.json().catch(() => null)
      if (raw !== null) {
        return decodePersonalRpcJson(raw) as PersonalRpcMethodMap[M]["result"]
      }
      throw new Error(`RPC 请求失败（HTTP ${response.status}）`)
    },
    subscribe(listener) {
      listeners.add(listener)
      ensureEventSource()
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
          closeEventSource()
        }
      }
    },
  }
}
