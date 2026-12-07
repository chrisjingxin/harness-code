/**
 * 【功能定义】主窗口关闭握手状态机：
 * - 页面正常且已就绪时，先发送 `personal:prepare-close` 等待渲染进程刷出草稿，再执行主进程落盘与资源停止；
 * - 页面已失效、尚未就绪、IPC 发送失败或在等待回执期间退出时，跳过死等，立即落盘主进程已接收的个人视图并释放执行资源；
 * - 主进程落盘/停止失败或页面超时无响应时，在信号退出下直接放行收尾，在交互模式下提供明确的“取消 / 仍然关闭(退出)”选择，避免卡死无法退出。
 *
 * 【协作边界】纯 TypeScript 状态机，不直接依赖运行时 `electron` 模块，便于独立单测覆盖全部时序分支。
 */
import { randomUUID } from "node:crypto"

export type ClosePromptReason =
  | "renderer-save-failed"
  | "renderer-timeout"
  | "main-flush-failed"
  | "execution-dispose-failed"

export type CloseFailureAction = "abort" | "force-close"

export interface CloseFailureContext {
  readonly reason: ClosePromptReason
  readonly rendererUnavailable: boolean
  readonly quitting: boolean
  readonly mainFlushed: boolean
}

export interface WindowCloseCoordinatorDeps {
  readonly timeoutMs?: number
  readonly createRequestId?: () => string
  isWindowDestroyed(): boolean
  isRendererReachable(): boolean
  isRendererReady(): boolean
  isQuitting(): boolean
  isSignalQuit(): boolean
  sendPrepareClose(requestId: string): boolean
  flushPersonal(): Promise<boolean>
  disposeResources(): Promise<void>
  allowAndClose(force: boolean): void
  onCloseAborted(): void
  onFailure(context: CloseFailureContext): Promise<CloseFailureAction>
}

export interface WindowCloseCoordinator {
  handleClose(preventDefault: () => void): void
  handleCloseReady(request: unknown, ready: unknown): Promise<void>
  handleRendererUnavailable(): void
  dispose(): void
}

type Phase = "idle" | "awaiting-renderer" | "flushing-main" | "prompting" | "closed"

export function createWindowCloseCoordinator(deps: WindowCloseCoordinatorDeps): WindowCloseCoordinator {
  const timeoutMs = deps.timeoutMs ?? 10_000
  const createRequestId = deps.createRequestId ?? (() => randomUUID())
  let phase: Phase = "idle"
  let allowedToClose = false
  let activeRequest: string | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const isStale = (requestId: string): boolean => phase === "closed" || activeRequest !== requestId

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const completeClose = (force: boolean) => {
    clearTimer()
    activeRequest = null
    phase = "closed"
    allowedToClose = true
    if (!deps.isWindowDestroyed()) deps.allowAndClose(force)
  }

  const abortClose = (requestId: string) => {
    if (isStale(requestId)) return
    clearTimer()
    activeRequest = null
    phase = "idle"
    deps.onCloseAborted()
  }

  const safeFlush = async (): Promise<boolean> => {
    try { return await deps.flushPersonal() }
    catch { return false }
  }

  const safeDispose = async (): Promise<boolean> => {
    try { await deps.disposeResources(); return true }
    catch { return false }
  }

  const resolveFailure = async (
    requestId: string,
    context: CloseFailureContext,
    resourcesDisposed: boolean,
  ): Promise<void> => {
    if (isStale(requestId)) return
    clearTimer()
    if (deps.isWindowDestroyed()) {
      completeClose(true)
      return
    }
    if (deps.isSignalQuit()) {
      if (!resourcesDisposed) await safeDispose()
      completeClose(true)
      return
    }
    phase = "prompting"
    let action: CloseFailureAction = "abort"
    try { action = await deps.onFailure(context) }
    catch { action = "abort" }
    if (isStale(requestId)) return
    if (action === "force-close") {
      if (!context.mainFlushed) await safeFlush()
      if (!resourcesDisposed) await safeDispose()
      completeClose(true)
      return
    }
    abortClose(requestId)
  }

  const finalizeMain = async (requestId: string, rendererUnavailable: boolean): Promise<void> => {
    if (isStale(requestId)) return
    clearTimer()
    phase = "flushing-main"
    const flushed = await safeFlush()
    if (isStale(requestId)) return
    if (!flushed) {
      // 页面已经失效时仍主动停止执行句柄，避免残留子进程；页面正常时保留运行态便于用户排查后重试。
      let disposed = false
      if (rendererUnavailable || deps.isSignalQuit()) {
        await safeDispose()
        disposed = true
      }
      if (isStale(requestId)) return
      await resolveFailure(requestId, {
        reason: "main-flush-failed",
        rendererUnavailable,
        quitting: deps.isQuitting(),
        mainFlushed: false,
      }, disposed)
      return
    }
    const disposed = await safeDispose()
    if (isStale(requestId)) return
    if (!disposed) {
      await resolveFailure(requestId, {
        reason: "execution-dispose-failed",
        rendererUnavailable,
        quitting: deps.isQuitting(),
        mainFlushed: true,
      }, true)
      return
    }
    completeClose(false)
  }

  const handleTimeout = (requestId: string) => {
    if (phase !== "awaiting-renderer" || activeRequest !== requestId) return
    clearTimer()
    phase = "flushing-main"
    void (async () => {
      const mainFlushed = await safeFlush()
      if (isStale(requestId)) return
      const rendererUnavailable = !deps.isRendererReachable()
      if (rendererUnavailable && mainFlushed) {
        const disposed = await safeDispose()
        if (isStale(requestId)) return
        if (disposed) {
          completeClose(false)
          return
        }
        await resolveFailure(requestId, {
          reason: "execution-dispose-failed",
          rendererUnavailable: true,
          quitting: deps.isQuitting(),
          mainFlushed: true,
        }, true)
        return
      }
      await resolveFailure(requestId, {
        reason: "renderer-timeout",
        rendererUnavailable,
        quitting: deps.isQuitting(),
        mainFlushed,
      }, false)
    })()
  }

  return {
    handleClose(preventDefault) {
      if (allowedToClose || phase === "closed") return
      preventDefault()
      if (phase !== "idle") return
      const requestId = createRequestId()
      activeRequest = requestId
      if (!deps.isRendererReachable() || !deps.isRendererReady()) {
        void finalizeMain(requestId, true)
        return
      }
      phase = "awaiting-renderer"
      timer = setTimeout(() => handleTimeout(requestId), timeoutMs)
      const sent = deps.sendPrepareClose(requestId)
      if (!sent && phase === "awaiting-renderer" && activeRequest === requestId) {
        void finalizeMain(requestId, true)
      }
    },

    async handleCloseReady(request, ready) {
      if (typeof request !== "string" || typeof ready !== "boolean") return
      if (phase !== "awaiting-renderer" || request !== activeRequest) return
      clearTimer()
      if (!ready) {
        const mainFlushed = await safeFlush()
        if (isStale(request)) return
        await resolveFailure(request, {
          reason: "renderer-save-failed",
          rendererUnavailable: !deps.isRendererReachable(),
          quitting: deps.isQuitting(),
          mainFlushed,
        }, false)
        return
      }
      await finalizeMain(request, false)
    },

    handleRendererUnavailable() {
      if (phase !== "awaiting-renderer" || !activeRequest) return
      const requestId = activeRequest
      void finalizeMain(requestId, true)
    },

    dispose() {
      clearTimer()
      activeRequest = null
      phase = "closed"
    },
  }
}
