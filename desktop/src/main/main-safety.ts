/**
 * 【功能定义】桌面主进程输出管道与渲染进程 IPC 发送防护：
 * 1. 当父进程（如开发启动器或冒烟脚本）退出导致 stdout/stderr 管道断开时，吸收 EPIPE / ERR_STREAM_DESTROYED，
 *    避免主进程或 Electron 内置 `console.error` 触发未捕获异常弹窗；
 * 2. 跟踪 `render-process-gone` / 主框架 `did-fail-load`，在渲染进程失效时跳过 `webContents.send`，
 *    避免向已退出页面发送 IPC 引发 `WebFrameMain.send` 异常与级联日志写入。
 *
 * 【协作边界】不引入运行时 `electron` 依赖，便于在纯 Node 单元测试中直接验证。
 */

export interface WritableStreamLike {
  readonly destroyed?: boolean
  readonly writableEnded?: boolean
  write(...args: unknown[]): boolean
  on(event: "error", listener: (error: unknown) => void): unknown
  removeListener(event: "error", listener: (error: unknown) => void): unknown
  listenerCount?(event: "error"): number
}

export interface WebFrameLike {
  readonly url?: string
  readonly detached?: boolean
  isDestroyed?(): boolean
}

export interface WebContentsLike {
  isDestroyed(): boolean
  isCrashed?(): boolean
  readonly mainFrame?: WebFrameLike | null
  send(channel: string, ...args: unknown[]): void
  on?(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown
}

export interface WindowLike {
  isDestroyed(): boolean
  readonly webContents: WebContentsLike
}

const BROKEN_PIPE_CODES = new Set(["EPIPE", "ERR_STREAM_DESTROYED"])
const guardedStreams = new WeakSet<WritableStreamLike>()
const unavailableContents = new WeakSet<WebContentsLike>()

/** 判断异常（含 `cause` 链）是否属于输出管道已断开错误，避免误吞其他真实错误。 */
export function isBrokenPipeError(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 4) return false
  const record = error as { code?: unknown; cause?: unknown }
  if (typeof record.code === "string" && BROKEN_PIPE_CODES.has(record.code)) return true
  return isBrokenPipeError(record.cause, depth + 1)
}

function invokeWriteCallback(args: readonly unknown[]): void {
  const last = args.at(-1)
  if (typeof last === "function") {
    try { (last as (error?: Error | null) => void)(null) } catch { /* 忽略回调自身异常。 */ }
  }
}

/**
 * 保护 stdout/stderr（或注入的测试流）在读端关闭后不再因同步或异步 EPIPE 崩溃。
 * 同一流重复安装幂等；返回的清理函数用于单元测试恢复原状。
 */
export function installStdioPipeGuard(
  streams: readonly (WritableStreamLike | null | undefined)[] = [
    process.stdout as unknown as WritableStreamLike,
    process.stderr as unknown as WritableStreamLike,
  ],
): () => void {
  const cleanups: (() => void)[] = []
  for (const stream of streams) {
    if (!stream || guardedStreams.has(stream)) continue
    guardedStreams.add(stream)
    let broken = false
    const originalWrite = stream.write
    const onError = (error: unknown) => {
      if (isBrokenPipeError(error)) {
        broken = true
        return
      }
      // 仅吞掉断管错误；无其他监听者时保留默认未处理错误语义。
      if (typeof stream.listenerCount !== "function" || stream.listenerCount("error") <= 1) {
        throw error
      }
    }
    const wrappedWrite = function (this: WritableStreamLike, ...args: unknown[]): boolean {
      if (broken || stream.destroyed || stream.writableEnded) {
        invokeWriteCallback(args)
        return false
      }
      try {
        return originalWrite.apply(this, args)
      } catch (error) {
        if (isBrokenPipeError(error)) {
          broken = true
          invokeWriteCallback(args)
          return false
        }
        throw error
      }
    }
    stream.on("error", onError)
    stream.write = wrappedWrite
    cleanups.push(() => {
      stream.removeListener("error", onError)
      if (stream.write === wrappedWrite) stream.write = originalWrite
      guardedStreams.delete(stream)
    })
  }
  return () => {
    for (const dispose of cleanups) dispose()
  }
}

/** 显式标记某个 `webContents` 当前不可达（例如渲染进程退出或主框架加载失败）。 */
export function markRendererUnavailable(contents: WebContentsLike): void {
  unavailableContents.add(contents)
}

/** 跟踪窗口渲染进程存活状态，页面重新加载开始时自动恢复可达标记。 */
export function trackRendererLifecycle(window: WindowLike): () => void {
  const contents = window.webContents
  if (!contents || typeof contents.on !== "function") return () => {}
  const onGone = () => { unavailableContents.add(contents) }
  const onFailLoad = (...args: unknown[]) => {
    const errorCode = args[1]
    const isMainFrame = args[4]
    // `-3` (ERR_ABORTED) 属于正常中止（如热重载/重定向），不视为页面失效。
    if (isMainFrame === true && errorCode !== -3) unavailableContents.add(contents)
  }
  const onStartLoading = () => { unavailableContents.delete(contents) }
  const onDestroyed = () => { unavailableContents.add(contents) }
  contents.on("render-process-gone", onGone)
  contents.on("did-fail-load", onFailLoad)
  contents.on("did-start-loading", onStartLoading)
  contents.on("destroyed", onDestroyed)
  return () => {
    if (contents.isDestroyed() || typeof contents.removeListener !== "function") return
    contents.removeListener("render-process-gone", onGone)
    contents.removeListener("did-fail-load", onFailLoad)
    contents.removeListener("did-start-loading", onStartLoading)
    contents.removeListener("destroyed", onDestroyed)
  }
}

/** 判断窗口及其主框架渲染进程是否仍可接收主进程下发的 IPC 消息。 */
export function isRendererReachable(window: WindowLike): boolean {
  if (typeof window.isDestroyed === "function" && window.isDestroyed()) return false
  const contents = window.webContents
  if (!contents || contents.isDestroyed() || unavailableContents.has(contents)) return false
  if (typeof contents.isCrashed === "function" && contents.isCrashed()) return false
  try {
    const frame = contents.mainFrame
    if (frame === null) return false
    if (frame && (frame.detached === true || frame.isDestroyed?.() === true)) return false
  } catch {
    return false
  }
  return true
}

/** 安全向窗口发送 IPC 通知；窗口/渲染进程不可达或发送失败时返回 `false` 而不抛出异常。 */
export function safeSendToWindow(window: WindowLike, channel: string, ...args: unknown[]): boolean {
  if (!isRendererReachable(window)) return false
  try {
    window.webContents.send(channel, ...args)
    return true
  } catch {
    return false
  }
}
