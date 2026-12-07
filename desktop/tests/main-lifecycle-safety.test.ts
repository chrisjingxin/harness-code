/**
 * 主进程输出管道断管（EPIPE）防护与窗口关闭握手状态机单元测试。
 * 覆盖：同步/异步 EPIPE 吸收、非 EPIPE 错误透传、render-process-gone 跳过 IPC、
 * 正常关窗、页面先退出/中途退出/未就绪/超时/落盘失败/停止失败/信号退出。
 */
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { test } from "node:test"
import { setTimeout as pause } from "node:timers/promises"
import {
  installStdioPipeGuard,
  isBrokenPipeError,
  isRendererReachable,
  safeSendToWindow,
  trackRendererLifecycle,
  type WebContentsLike,
  type WindowLike,
  type WritableStreamLike,
} from "../src/main/main-safety.ts"
import {
  createWindowCloseCoordinator,
  type CloseFailureAction,
  type CloseFailureContext,
} from "../src/main/window-close.ts"

function makeErrno(code: string, message = code): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException
  err.code = code
  return err
}

class FakeWritable extends EventEmitter implements WritableStreamLike {
  destroyed = false
  writableEnded = false
  writes: unknown[][] = []
  impl: (...args: unknown[]) => boolean = () => true

  write(...args: unknown[]): boolean {
    this.writes.push(args)
    return this.impl(...args)
  }
}

class FakeWebContents extends EventEmitter implements WebContentsLike {
  destroyed = false
  crashed = false
  mainFrame: { url?: string; detached?: boolean; isDestroyed?: () => boolean } | null = {
    url: "file:///index.html",
    detached: false,
    isDestroyed: () => false,
  }
  sent: Array<{ channel: string; args: unknown[] }> = []
  sendImpl: ((channel: string, ...args: unknown[]) => void) | null = null

  isDestroyed(): boolean { return this.destroyed }
  isCrashed(): boolean { return this.crashed }
  send(channel: string, ...args: unknown[]): void {
    if (this.sendImpl) this.sendImpl(channel, ...args)
    this.sent.push({ channel, args })
  }
}

function makeFakeWindow() {
  const webContents = new FakeWebContents()
  let destroyed = false
  const window: WindowLike & { setDestroyed(value: boolean): void } = {
    isDestroyed: () => destroyed,
    setDestroyed: value => { destroyed = value },
    webContents,
  }
  return { window, webContents }
}

test("isBrokenPipeError 仅识别 EPIPE 与 ERR_STREAM_DESTROYED（含 cause 链）", () => {
  assert.equal(isBrokenPipeError(makeErrno("EPIPE", "write EPIPE")), true)
  assert.equal(isBrokenPipeError(makeErrno("ERR_STREAM_DESTROYED")), true)
  assert.equal(isBrokenPipeError(new Error("wrapped", { cause: makeErrno("EPIPE") })), true)
  assert.equal(isBrokenPipeError(makeErrno("ENOENT")), false)
  assert.equal(isBrokenPipeError(new TypeError("boom")), false)
  assert.equal(isBrokenPipeError("EPIPE"), false)
  assert.equal(isBrokenPipeError(null), false)
})

test("installStdioPipeGuard 吸收同步与异步 EPIPE 并短路后续写入，不吞掉其他真实错误", () => {
  const stdout = new FakeWritable()
  const stderr = new FakeWritable()
  const dispose = installStdioPipeGuard([stdout, stderr])
  // 重复安装应幂等，不重复包裹。
  const disposeDup = installStdioPipeGuard([stdout, stderr])

  try {
    // 1. 同步 write EPIPE：不抛出、触发回调、后续写入直接短路。
    stderr.impl = () => { throw makeErrno("EPIPE", "write EPIPE") }
    let cb1Called = false
    assert.equal(stderr.write("first", () => { cb1Called = true }), false)
    assert.equal(cb1Called, true)
    assert.equal(stderr.writes.length, 1)

    let cb2Called = false
    assert.equal(stderr.write("second", () => { cb2Called = true }), false)
    assert.equal(cb2Called, true)
    assert.equal(stderr.writes.length, 1, "断管后不应继续触发底层 write")

    // 2. 异步 error 事件（EPIPE）：吸收并标记断管。
    stdout.emit("error", makeErrno("EPIPE", "write EPIPE"))
    assert.equal(stdout.write("after-async-epipe"), false)
    assert.equal(stdout.writes.length, 0)

    // 3. 非 EPIPE 同步错误与异步错误仍按原语义抛出。
    const other = new FakeWritable()
    const disposeOther = installStdioPipeGuard([other])
    try {
      other.impl = () => { throw makeErrno("EINVAL", "bad fd") }
      assert.throws(() => other.write("bad"), /bad fd/)
      assert.throws(() => other.emit("error", makeErrno("EACCES", "denied")), /denied/)
    } finally {
      disposeOther()
    }
  } finally {
    disposeDup()
    dispose()
  }

  // 恢复后 write 回到原始实现。
  stderr.impl = () => true
  assert.equal(stderr.write("restored"), true)
  assert.equal(stderr.writes.length, 2)
})

test("trackRendererLifecycle 与 safeSendToWindow 在页面退出、加载失败与帧分离时跳过 IPC 发送", () => {
  const { window, webContents } = makeFakeWindow()
  const untrack = trackRendererLifecycle(window)
  try {
    assert.equal(isRendererReachable(window), true)
    assert.equal(safeSendToWindow(window, "ping", 1), true)
    assert.equal(webContents.sent.length, 1)

    // clean-exit / killed 即使 isCrashed() 为 false 也必须跳过发送。
    webContents.emit("render-process-gone", {}, { reason: "clean-exit", exitCode: 0 })
    assert.equal(isRendererReachable(window), false)
    assert.equal(safeSendToWindow(window, "ping", 2), false)
    assert.equal(webContents.sent.length, 1)

    // 重新加载开始后恢复可达。
    webContents.emit("did-start-loading")
    assert.equal(isRendererReachable(window), true)

    // ERR_ABORTED (-3) 与子框架失败不视为页面失效。
    webContents.emit("did-fail-load", {}, -3, "ABORTED", "http://127.0.0.1/", true)
    webContents.emit("did-fail-load", {}, -102, "CONN_REFUSED", "http://127.0.0.1/sub", false)
    assert.equal(isRendererReachable(window), true)

    // 主框架真实加载失败标记不可达。
    webContents.emit("did-fail-load", {}, -102, "CONN_REFUSED", "http://127.0.0.1/", true)
    assert.equal(isRendererReachable(window), false)

    // 重载恢复后验证 mainFrame 分离/销毁与同步抛错。
    webContents.emit("did-start-loading")
    webContents.mainFrame = { detached: true }
    assert.equal(safeSendToWindow(window, "ping", 3), false)

    webContents.mainFrame = null
    assert.equal(safeSendToWindow(window, "ping", 4), false)

    webContents.mainFrame = { detached: false, isDestroyed: () => false }
    webContents.sendImpl = () => { throw new Error("Render frame was disposed") }
    assert.equal(safeSendToWindow(window, "ping", 5), false)

    webContents.sendImpl = null
    window.setDestroyed(true)
    assert.equal(safeSendToWindow(window, "ping", 6), false)
  } finally {
    untrack()
  }
})

test("WindowCloseCoordinator：页面正常时完成 prepare-close、落盘与停止资源后关闭", async () => {
  const events: string[] = []
  const sentIds: string[] = []
  let allowed = 0
  let prevented = 0
  let aborted = 0
  const coordinator = createWindowCloseCoordinator({
    timeoutMs: 500,
    createRequestId: () => `req-${sentIds.length + 1}`,
    isWindowDestroyed: () => false,
    isRendererReachable: () => true,
    isRendererReady: () => true,
    isQuitting: () => true,
    isSignalQuit: () => false,
    sendPrepareClose: id => { sentIds.push(id); events.push(`send:${id}`); return true },
    flushPersonal: async () => { events.push("flush"); return true },
    disposeResources: async () => { events.push("dispose") },
    allowAndClose: force => { allowed += 1; events.push(`close:${force}`) },
    onCloseAborted: () => { aborted += 1 },
    onFailure: async () => { throw new Error("不应弹出失败对话框") },
  })

  coordinator.handleClose(() => { prevented += 1 })
  // 进行中的重复关窗请求应被忽略。
  coordinator.handleClose(() => { prevented += 1 })
  assert.equal(prevented, 2)
  assert.deepEqual(sentIds, ["req-1"])

  // 错误的 requestId 必须被忽略。
  await coordinator.handleCloseReady("stale-req", true)
  assert.equal(allowed, 0)

  await coordinator.handleCloseReady("req-1", true)
  assert.deepEqual(events, ["send:req-1", "flush", "dispose", "close:false"])
  assert.equal(aborted, 0)

  // 已放行后再次触发 close 不再阻止。
  coordinator.handleClose(() => { prevented += 1 })
  assert.equal(prevented, 2)
})

test("WindowCloseCoordinator：页面已失效或中途退出时跳过死等，立即落盘并释放资源关闭", async () => {
  // 1. 关窗前页面已退出
  const order1: string[] = []
  let promptCalls = 0
  const c1 = createWindowCloseCoordinator({
    timeoutMs: 5000,
    isWindowDestroyed: () => false,
    isRendererReachable: () => false,
    isRendererReady: () => false,
    isQuitting: () => true,
    isSignalQuit: () => false,
    sendPrepareClose: () => { order1.push("unexpected-send"); return false },
    flushPersonal: async () => { order1.push("flush"); return true },
    disposeResources: async () => { order1.push("dispose") },
    allowAndClose: force => { order1.push(`close:${force}`) },
    onCloseAborted: () => { order1.push("abort") },
    onFailure: async () => { promptCalls += 1; return "abort" },
  })
  c1.handleClose(() => {})
  await pause(20)
  assert.deepEqual(order1, ["flush", "dispose", "close:false"])
  assert.equal(promptCalls, 0)

  // 2. 等待 prepare-close 期间渲染进程退出，立即取消超时并落盘关闭
  const order2: string[] = []
  const c2 = createWindowCloseCoordinator({
    timeoutMs: 5000,
    isWindowDestroyed: () => false,
    isRendererReachable: () => true,
    isRendererReady: () => true,
    isQuitting: () => true,
    isSignalQuit: () => false,
    sendPrepareClose: () => { order2.push("send"); return true },
    flushPersonal: async () => { order2.push("flush"); return true },
    disposeResources: async () => { order2.push("dispose") },
    allowAndClose: force => { order2.push(`close:${force}`) },
    onCloseAborted: () => { order2.push("abort") },
    onFailure: async () => { throw new Error("不应弹窗") },
  })
  c2.handleClose(() => {})
  c2.handleRendererUnavailable()
  await pause(20)
  assert.deepEqual(order2, ["send", "flush", "dispose", "close:false"])
  c2.dispose()
})

test("WindowCloseCoordinator：页面失效但落盘/停止失败及页面超时均提供明确退出路径；信号退出不弹窗", async () => {
  const contexts: CloseFailureContext[] = []
  let nextAction: CloseFailureAction = "abort"
  let flushed = false
  let disposeCount = 0
  let closedForce: boolean | null = null
  let aborted = 0

  const c = createWindowCloseCoordinator({
    timeoutMs: 40,
    isWindowDestroyed: () => false,
    isRendererReachable: () => false,
    isRendererReady: () => false,
    isQuitting: () => true,
    isSignalQuit: () => false,
    sendPrepareClose: () => false,
    flushPersonal: async () => flushed,
    disposeResources: async () => { disposeCount += 1 },
    allowAndClose: force => { closedForce = force },
    onCloseAborted: () => { aborted += 1 },
    onFailure: async ctx => { contexts.push(ctx); return nextAction },
  })

  // 首次取消：页面失效时已先释放执行资源，且允许用户稍后重试。
  c.handleClose(() => {})
  await pause(20)
  assert.equal(disposeCount, 1)
  assert.equal(aborted, 1)
  assert.equal(closedForce, null)
  assert.equal(contexts[0]?.reason, "main-flush-failed")
  assert.equal(contexts[0]?.rendererUnavailable, true)

  // 再次关闭选择“仍然退出”：强制关闭放行。
  nextAction = "force-close"
  c.handleClose(() => {})
  await pause(20)
  assert.equal(closedForce, true)

  // 信号退出（SIGTERM/SIGINT）：即使落盘与停止失败也不弹交互弹窗。
  let signalPrompted = false
  let signalClosed = false
  const cSignal = createWindowCloseCoordinator({
    timeoutMs: 40,
    isWindowDestroyed: () => false,
    isRendererReachable: () => true,
    isRendererReady: () => true,
    isQuitting: () => true,
    isSignalQuit: () => true,
    sendPrepareClose: () => true,
    flushPersonal: async () => false,
    disposeResources: async () => { throw new Error("agent stuck") },
    allowAndClose: force => { signalClosed = force },
    onCloseAborted: () => {},
    onFailure: async () => { signalPrompted = true; return "abort" },
  })
  cSignal.handleClose(() => {})
  await pause(80)
  assert.equal(signalPrompted, false)
  assert.equal(signalClosed, true)

  // 页面存活但超时无响应：先刷出主进程已收数据，弹窗后选择“仍然关闭”完成收尾。
  const timeoutContexts: CloseFailureContext[] = []
  let timeoutDisposed = 0
  let timeoutClosed: boolean | null = null
  const cTimeout = createWindowCloseCoordinator({
    timeoutMs: 30,
    isWindowDestroyed: () => false,
    isRendererReachable: () => true,
    isRendererReady: () => true,
    isQuitting: () => false,
    isSignalQuit: () => false,
    sendPrepareClose: () => true,
    flushPersonal: async () => true,
    disposeResources: async () => { timeoutDisposed += 1 },
    allowAndClose: force => { timeoutClosed = force },
    onCloseAborted: () => {},
    onFailure: async ctx => { timeoutContexts.push(ctx); return "force-close" },
  })
  cTimeout.handleClose(() => {})
  await pause(80)
  assert.equal(timeoutContexts.length, 1)
  assert.equal(timeoutContexts[0]?.reason, "renderer-timeout")
  assert.equal(timeoutContexts[0]?.mainFlushed, true)
  assert.equal(timeoutDisposed, 1)
  assert.equal(timeoutClosed, true)
})
