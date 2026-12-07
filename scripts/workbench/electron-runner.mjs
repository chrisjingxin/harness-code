/**
 * 【功能定义】桌面开发/预览/冒烟共用启动与进程树回收工具：
 * 1. 解析并校验转发给 `electron-vite` 与 Electron 的参数，避免嵌套 npm 吞掉 `--user-data-dir`；
 * 2. 在 POSIX 上以独立进程组（`detached: true`）拉起子进程，覆盖正常退出、异常、超时、取消与父进程信号，
 *    先向整组发送 `SIGTERM` 等待优雅落盘退出，超时后升级 `SIGKILL` 清理残留的 Vite / Electron / 子服务进程。
 */
import { spawn, spawnSync } from "node:child_process"
import { resolve } from "node:path"
import { setTimeout as pause } from "node:timers/promises"

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/

const ELECTRON_VITE_BOOLEAN_FLAGS = new Set([
  "-w",
  "--watch",
  "--sourcemap",
  "--clearScreen",
  "--noSandbox",
  "--rendererOnly",
  "--skipBuild",
  "--ignoreConfigWarning",
  "-h",
  "--help",
  "-v",
  "--version",
])

const ELECTRON_VITE_VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "-m",
  "--mode",
  "-l",
  "--logLevel",
  "--base",
  "--entry",
  "--outDir",
  "--remoteDebuggingPort",
])

function isElectronViteValueFlagAssignment(token) {
  const eq = token.indexOf("=")
  return eq > 0 && ELECTRON_VITE_VALUE_FLAGS.has(token.slice(0, eq))
}

/** 校验并提取 Electron 参数中的 `--user-data-dir`，缺失值或含控制字符时 fail-closed 抛错。 */
export function extractUserDataDir(electronArgs, cwd = process.cwd()) {
  let result = null
  for (let i = 0; i < electronArgs.length; i += 1) {
    const token = electronArgs[i]
    if (token === "--user-data-dir") {
      const next = electronArgs[i + 1]
      if (!next || next.startsWith("-") || !next.trim() || CONTROL_CHAR_PATTERN.test(next)) {
        throw new Error("缺少有效的 --user-data-dir 目录路径。")
      }
      result = resolve(cwd, next)
      i += 1
      continue
    }
    if (token.startsWith("--user-data-dir=")) {
      const value = token.slice("--user-data-dir=".length)
      if (!value.trim() || CONTROL_CHAR_PATTERN.test(value)) {
        throw new Error("缺少有效的 --user-data-dir 目录路径。")
      }
      result = resolve(cwd, value)
    }
  }
  return result
}

/**
 * 将外部传入的参数拆分为 `electron-vite` 选项与 Electron 运行参数。
 * 无论调用方写 `npm run dev -- --user-data-dir=...` 还是 `npm run dev -- -- --user-data-dir=...`，
 * Electron 参数都会稳定落到 `electron-vite <op> ... -- <electronArgs>` 之后。
 */
export function splitElectronViteArgs(rawArgs, cwd = process.cwd()) {
  const args = [...rawArgs]
  const separatorIndex = args.indexOf("--")
  const viteArgs = []
  const electronArgs = []

  const head = separatorIndex === -1 ? args : args.slice(0, separatorIndex)
  for (let i = 0; i < head.length; i += 1) {
    const token = head[i]
    if (ELECTRON_VITE_BOOLEAN_FLAGS.has(token) || isElectronViteValueFlagAssignment(token)) {
      viteArgs.push(token)
      continue
    }
    if (ELECTRON_VITE_VALUE_FLAGS.has(token)) {
      const value = head[i + 1]
      if (value === undefined) throw new Error(`选项 ${token} 缺少参数值。`)
      viteArgs.push(token, value)
      i += 1
      continue
    }
    // 非 electron-vite 选项（如 --user-data-dir、--remote-debugging-port、--inspect）统一透传给 Electron。
    electronArgs.push(token)
    if (token === "--user-data-dir" && head[i + 1] !== undefined && !head[i + 1].startsWith("-")) {
      electronArgs.push(head[i + 1])
      i += 1
    }
  }

  if (separatorIndex !== -1) {
    const tail = args.slice(separatorIndex + 1)
    let start = 0
    while (start < tail.length && tail[start] === "--") start += 1
    electronArgs.push(...tail.slice(start))
  }

  const userDataDir = extractUserDataDir(electronArgs, cwd)
  return { viteArgs, electronArgs, userDataDir }
}

/** 构造直接传给 `electron-vite/bin/electron-vite.js` 的完整 CLI 参数列表。 */
export function buildElectronViteCliArgs(operation, rawArgs, options = {}) {
  const { defaultSkipBuild = false, cwd = process.cwd() } = options
  const { viteArgs, electronArgs, userDataDir } = splitElectronViteArgs(rawArgs, cwd)
  const finalViteArgs = [...viteArgs]
  if (operation === "preview" && defaultSkipBuild && !finalViteArgs.includes("--skipBuild")) {
    finalViteArgs.push("--skipBuild")
  }
  const cliArgs = [
    operation,
    ...finalViteArgs,
    ...(electronArgs.length > 0 ? ["--", ...electronArgs] : []),
  ]
  return { cliArgs, viteArgs: finalViteArgs, electronArgs, userDataDir }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

export function isProcessGroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return false
  if (process.platform === "win32") return isProcessAlive(pgid)
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

function sendSignalQuiet(target, signal) {
  try {
    process.kill(target, signal)
    return true
  } catch (error) {
    if (error?.code === "ESRCH") return false
    return false
  }
}

/**
 * 终止受管子进程及其整个进程组（含 Electron、Vite 与派生服务子进程）。
 * 先发 `SIGTERM` 给足优雅退出窗口，仍有存活成员时升级 `SIGKILL`。
 */
export async function terminateProcessTree(child, options = {}) {
  const {
    graceMs = 3000,
    killWaitMs = 1500,
    pollMs = 40,
    detached = process.platform !== "win32",
  } = options
  const pid = child?.pid
  if (!pid) return { exited: true, escalatedToKill: false }

  const childExited = () => child.exitCode !== null || child.signalCode !== null

  if (process.platform === "win32") {
    if (childExited() && !isProcessAlive(pid)) return { exited: true, escalatedToKill: false }
    try { child.kill("SIGTERM") } catch { /* 进程可能已退出。 */ }
    const deadline = Date.now() + graceMs
    while ((!childExited() || isProcessAlive(pid)) && Date.now() < deadline) {
      await pause(pollMs)
    }
    if (childExited() && !isProcessAlive(pid)) return { exited: true, escalatedToKill: false }
    spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore" })
    const killDeadline = Date.now() + killWaitMs
    while ((!childExited() || isProcessAlive(pid)) && Date.now() < killDeadline) {
      await pause(pollMs)
    }
    return { exited: childExited() && !isProcessAlive(pid), escalatedToKill: true }
  }

  const target = detached ? -pid : pid
  const stillAlive = () => (detached ? isProcessGroupAlive(pid) || !childExited() : !childExited() || isProcessAlive(pid))
  if (!stillAlive()) return { exited: true, escalatedToKill: false }

  sendSignalQuiet(target, "SIGTERM")
  if (!childExited()) {
    try { child.kill("SIGTERM") } catch { /* 忽略已退出错误。 */ }
  }

  const deadline = Date.now() + graceMs
  while (stillAlive() && Date.now() < deadline) {
    await pause(pollMs)
  }
  if (!stillAlive()) return { exited: true, escalatedToKill: false }

  sendSignalQuiet(target, "SIGKILL")
  if (!childExited()) {
    try { child.kill("SIGKILL") } catch { /* 忽略已退出错误。 */ }
  }

  const killDeadline = Date.now() + killWaitMs
  while (stillAlive() && Date.now() < killDeadline) {
    await pause(pollMs)
  }
  return { exited: !stillAlive(), escalatedToKill: true }
}

/**
 * 以受管进程组方式启动子进程，统一覆盖正常结束、启动失败、超时、AbortSignal 取消与父进程信号。
 * `stop()` 与 `wait()` 均可幂等调用，保证退出前整组进程已收尾并执行 `onCleanup`。
 */
export function spawnManagedProcess(command, args, options = {}) {
  const {
    cwd,
    env,
    stdio = "inherit",
    detached = process.platform !== "win32",
    graceMs = 3000,
    killWaitMs = 1500,
    timeoutMs,
    signal,
    trapParentSignals = false,
    onCleanup,
  } = options

  const child = spawn(command, args, { cwd, env, stdio, detached })
  let stopPromise = null
  let cleanupPromise = null
  let stopReason = null
  let timer = null
  let cleanedSync = false

  const runCleanup = () => {
    if (!cleanupPromise) {
      cleanupPromise = Promise.resolve().then(() => onCleanup?.()).catch(() => {})
    }
    return cleanupPromise
  }

  const stop = (reason = "stopped") => {
    stopReason ??= reason
    if (!stopPromise) {
      stopPromise = terminateProcessTree(child, { graceMs, killWaitMs, detached }).finally(() => {
        cleanedSync = true
        detachListeners()
      })
    }
    return stopPromise
  }

  const onAbort = () => { void stop("aborted") }
  const parentHandlers = new Map()
  const onParentExit = () => {
    if (cleanedSync || !child.pid) return
    if (process.platform === "win32") {
      try { child.kill("SIGTERM") } catch { /* 忽略。 */ }
      return
    }
    sendSignalQuiet(detached ? -child.pid : child.pid, "SIGTERM")
  }

  const detachListeners = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (signal) signal.removeEventListener("abort", onAbort)
    for (const [sig, handler] of parentHandlers) process.removeListener(sig, handler)
    parentHandlers.clear()
    process.removeListener("exit", onParentExit)
  }

  process.on("exit", onParentExit)
  if (signal) {
    if (signal.aborted) {
      void stop("aborted")
    } else {
      signal.addEventListener("abort", onAbort, { once: true })
    }
  }
  if (typeof timeoutMs === "number" && timeoutMs > 0) {
    timer = setTimeout(() => { void stop("timeout") }, timeoutMs)
  }
  if (trapParentSignals) {
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const handler = () => { void stop(sig) }
      parentHandlers.set(sig, handler)
      process.on(sig, handler)
    }
  }

  const exitPromise = new Promise((resolveExit, rejectExit) => {
    let settled = false
    child.once("error", async error => {
      if (settled) return
      settled = true
      await stop("error")
      await runCleanup()
      rejectExit(error)
    })
    child.once("close", async (code, exitSignal) => {
      if (settled) return
      settled = true
      // 即使主启动器（如 electron-vite）先行退出，也要确认同组内的 Electron/Vite 已全部收尾。
      const termination = await stop(stopReason ?? "exited")
      await runCleanup()
      resolveExit({
        code,
        signal: exitSignal,
        reason: stopReason,
        escalatedToKill: termination.escalatedToKill,
      })
    })
  })

  return {
    child,
    pgid: detached ? child.pid : null,
    stop: async (reason = "stopped") => {
      const result = await stop(reason)
      await runCleanup()
      return result
    },
    wait: () => exitPromise,
    getReason: () => stopReason,
  }
}
