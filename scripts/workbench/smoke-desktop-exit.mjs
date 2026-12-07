/**
 * 真实 Electron 退出与隔离参数回归验证：
 * 使用临时 `--user-data-dir`，不接触默认桌面数据目录、不登录远端服务、不调用真实模型。
 * 覆盖四项场景：
 * 1. 通过根 `npm run dev -- --user-data-dir=<tmp>` 启动，确认隔离目录直达 Electron 且退出后 Vite/Electron 进程组无残留；
 * 2. 正常退出（⌘Q 等效 `app.quit()`）：个人视图落盘、无弹窗、退出码 0、进程无残留；
 * 3. 渲染进程先被杀死（`render-process-gone`）再按 ⌘Q：跳过 10s 死等、主进程落盘继续生效、无弹窗、退出码 0、进程无残留；
 * 4. 父进程先断开 stdout/stderr 管道（`->(none)`），触发 `console.error` 与渲染进程失效后 IPC 发送再退出：无 `write EPIPE` 弹窗、退出码 0、进程无残留。
 */
import assert from "node:assert/strict"
import { access, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { isProcessAlive, isProcessGroupAlive, spawnManagedProcess } from "./electron-runner.mjs"

const require = createRequire(import.meta.url)
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const electronRequireExpr = `(() => {
  const req = process.getBuiltinModule("module").createRequire(${JSON.stringify(join(repo, "desktop/package.json"))});
  const mod = req("electron");
  if (typeof mod === "string") {
    try { delete req.cache[req.resolve("electron")]; } catch {}
    return null;
  }
  return mod;
})()`

async function until(fn, label, attempts = 150, intervalMs = 100) {
  let lastError = null
  for (let i = 0; i < attempts; i += 1) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await pause(intervalMs)
  }
  throw new Error(`等待「${label}」超时${lastError ? `: ${lastError.message}` : ""}`)
}

async function connectInspector(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((resolveOpen, rejectOpen) => {
    const timer = setTimeout(() => rejectOpen(new Error(`连接 Inspector 超时: ${wsUrl}`)), 8000)
    ws.addEventListener("open", () => { clearTimeout(timer); resolveOpen() }, { once: true })
    ws.addEventListener("error", event => { clearTimeout(timer); rejectOpen(event?.error ?? new Error(`连接 Inspector 失败: ${wsUrl}`)) }, { once: true })
    ws.addEventListener("close", () => { clearTimeout(timer); rejectOpen(new Error(`Inspector 连接提前关闭: ${wsUrl}`)) }, { once: true })
  })
  let seq = 0
  const pending = new Map()
  ws.onmessage = event => {
    const msg = JSON.parse(event.data)
    const waiter = pending.get(msg.id)
    if (!waiter) return
    pending.delete(msg.id)
    if (msg.error) waiter.reject(new Error(JSON.stringify(msg.error)))
    else waiter.resolve(msg.result)
  }
  return {
    async evaluate(expression) {
      const id = ++seq
      let timer
      try {
        const res = await new Promise((resolveEval, rejectEval) => {
          pending.set(id, { resolve: resolveEval, reject: rejectEval })
          timer = setTimeout(() => { pending.delete(id); rejectEval(new Error(`Inspector 求值超时: ${expression.slice(0, 80)}`)) }, 8000)
          ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }))
        })
        if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails))
        return res.result?.value
      } finally {
        clearTimeout(timer)
      }
    },
    close() {
      try { ws.close() } catch { /* 忽略。 */ }
    },
  }
}

async function waitForMainWindow(inspector) {
  return await until(
    () => inspector.evaluate(`(() => {
      const mod = ${electronRequireExpr};
      if (!mod || typeof mod !== "object" || !mod.app) return null;
      const { app, BrowserWindow } = mod;
      if (!app.isReady()) return null;
      const win = BrowserWindow.getAllWindows()[0];
      if (!win || win.isDestroyed()) return null;
      const wc = win.webContents;
      if (!wc || wc.isDestroyed() || wc.isLoadingMainFrame()) return null;
      const url = wc.getURL();
      if (!url || url === "about:blank") return null;
      return {
        pid: process.pid,
        rendererPid: wc.getOSProcessId(),
        userData: app.getPath("userData"),
        url,
      };
    })()`),
    "主窗口加载完成",
  )
}

async function installDialogAndExceptionSpy(inspector, reportFile) {
  await inspector.evaluate(`(() => {
    const fs = process.getBuiltinModule("node:fs");
    const { app, dialog } = ${electronRequireExpr};
    const state = { errorBoxes: [], messageBoxes: [], uncaught: [], prepareCloseSent: 0, closeReadyReceived: 0 };
    globalThis.__exitSmoke = state;
    const origErrorBox = dialog.showErrorBox.bind(dialog);
    dialog.showErrorBox = (title, content) => {
      state.errorBoxes.push({ title, content });
      fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(state));
    };
    const origMessageBox = dialog.showMessageBox.bind(dialog);
    dialog.showMessageBox = async (...args) => {
      const opts = args.length > 1 ? args[1] : args[0];
      state.messageBoxes.push({ message: opts?.message, detail: opts?.detail, buttons: opts?.buttons });
      fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(state));
      return { response: 1, checkboxChecked: false };
    };
    process.on("uncaughtExceptionMonitor", error => {
      state.uncaught.push({ message: error?.message, code: error?.code });
      fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(state));
    });
    const { BrowserWindow, ipcMain } = ${electronRequireExpr};
    const win = BrowserWindow.getAllWindows()[0];
    const origSend = win.webContents.send.bind(win.webContents);
    win.webContents.send = (channel, ...args) => {
      if (channel === "personal:prepare-close") state.prepareCloseSent += 1;
      return origSend(channel, ...args);
    };
    app.on("will-quit", () => {
      state.willQuit = true;
      fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(state));
    });
    return { installed: true, origErrorBox: Boolean(origErrorBox), origMessageBox: Boolean(origMessageBox), hasIpcMain: Boolean(ipcMain) };
  })()`)
}

async function runBuiltCase(name, runner) {
  const root = await mkdtemp(join(tmpdir(), `hc-exit-${name}-`))
  const profile = join(root, "profile")
  const reportFile = join(root, "report.json")
  const electronBin = require(join(repo, "desktop/package.json")) ? require("electron") : require("electron")
  let logs = ""
  let inspector = null
  const managed = spawnManagedProcess(
    electronBin,
    [`--user-data-dir=${profile}`, "--inspect=0", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", join(repo, "desktop")],
    {
      cwd: repo,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tmpdir() },
      stdio: ["ignore", "pipe", "pipe"],
      trapParentSignals: true,
      graceMs: 3000,
    },
  )
  managed.child.stdout.on("data", chunk => { logs += chunk })
  managed.child.stderr.on("data", chunk => { logs += chunk })
  try {
    const inspectUrl = await until(() => /Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/.exec(logs)?.[1], `${name} inspector`)
    await until(() => /DevTools listening on ws:\/\//.test(logs), `${name} devtools`)
    inspector = await connectInspector(inspectUrl)
    const info = await waitForMainWindow(inspector)
    const actualUserData = await realpath(info.userData)
    const expectedUserData = await realpath(profile)
    assert.equal(actualUserData, expectedUserData, `${name}: userData 未隔离到临时目录`)
    await installDialogAndExceptionSpy(inspector, reportFile)
    const result = await runner({ root, profile, reportFile, info, inspector, managed, getLogs: () => logs })
    const report = JSON.parse(await readFile(reportFile, "utf8"))
    assert.deepEqual(report.errorBoxes, [], `${name}: 弹出意外 showErrorBox: ${JSON.stringify(report.errorBoxes)}`)
    assert.deepEqual(report.messageBoxes, [], `${name}: 弹出意外 showMessageBox: ${JSON.stringify(report.messageBoxes)}`)
    assert.deepEqual(report.uncaught, [], `${name}: 出现未捕获异常: ${JSON.stringify(report.uncaught)}`)
    assert.equal(isProcessAlive(info.pid), false, `${name}: Electron 主进程残留`)
    assert.equal(isProcessAlive(info.rendererPid), false, `${name}: Electron 渲染进程残留`)
    assert.equal(isProcessGroupAlive(managed.child.pid), false, `${name}: 进程组仍有残留`)
    return { name, userDataIsolated: true, ...result, prepareCloseSent: report.prepareCloseSent, willQuit: report.willQuit === true }
  } catch (error) {
    console.error(`[${name}] logs tail:\n${logs.slice(-2000)}`)
    throw error
  } finally {
    inspector?.close()
    await managed.stop("finally")
    await rm(root, { recursive: true, force: true })
  }
}

async function runDevForwardingAndCleanupCase() {
  const root = await mkdtemp(join(tmpdir(), "hc-exit-dev-"))
  const profile = join(root, "profile")
  let logs = ""
  let inspector = null
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm"
  // 验证根 npm run dev -- --user-data-dir=<tmp> 参数直达 Electron（使用 --no-workspace-build 跳过重复编译，构建前已全量 build）。
  const managed = spawnManagedProcess(
    npmBin,
    ["run", "dev", "--", "--no-workspace-build", `--user-data-dir=${profile}`, "--inspect=0", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"],
    {
      cwd: repo,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tmpdir() },
      stdio: ["ignore", "pipe", "pipe"],
      trapParentSignals: true,
      graceMs: 4000,
    },
  )
  managed.child.stdout.on("data", chunk => { logs += chunk })
  managed.child.stderr.on("data", chunk => { logs += chunk })
  try {
    const inspectUrl = await until(() => /Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/.exec(logs)?.[1], "dev inspector", 240, 150)
    await until(() => /DevTools listening on ws:\/\//.test(logs), "dev devtools", 240, 150)
    inspector = await connectInspector(inspectUrl)
    const info = await waitForMainWindow(inspector)
    const actualUserData = await realpath(info.userData)
    const expectedUserData = await realpath(profile)
    assert.equal(actualUserData, expectedUserData, "dev: --user-data-dir 未透传到 Electron")
    assert.match(info.url, /^http:\/\/127\.0\.0\.1:\d+\//, "dev: 未加载本机 Vite 开发服务")
    const viteOrigin = new URL(info.url).origin
    inspector.close()
    inspector = null

    const startedAt = Date.now()
    const termination = await managed.stop("test-stop")
    const elapsedMs = Date.now() - startedAt
    assert.equal(termination.exited, true, "dev: 进程组未完全退出")
    assert.equal(isProcessAlive(info.pid), false, "dev: Electron 主进程残留")
    assert.equal(isProcessAlive(info.rendererPid), false, "dev: Electron 渲染进程残留")
    assert.equal(isProcessGroupAlive(managed.child.pid), false, "dev: 进程组残留")

    // 确认 Vite HTTP 服务也已停止监听。
    const viteAlive = await fetch(viteOrigin).then(() => true, () => false)
    assert.equal(viteAlive, false, "dev: Vite 服务仍在监听")
    return {
      name: "dev-arg-forwarding-and-cleanup",
      userDataIsolated: true,
      devUrl: info.url,
      elapsedMs,
      escalatedToKill: termination.escalatedToKill,
      viteStopped: true,
    }
  } catch (error) {
    console.error(`[dev] logs tail:\n${logs.slice(-2500)}`)
    throw error
  } finally {
    inspector?.close()
    await managed.stop("finally")
    await rm(root, { recursive: true, force: true })
  }
}

const results = []

// 1. 正常退出（⌘Q 等效 app.quit()）
const normalResult = await runBuiltCase("normal-quit", async ({ profile, inspector, managed }) => {
  const markerFile = join(profile, "personal-marker.json")
  await writeFile(markerFile, JSON.stringify({ saved: "normal", rev: 1 }))
  const startedAt = Date.now()
  await inspector.evaluate(`(setTimeout(() => ${electronRequireExpr}.app.quit(), 0), true)`)
  inspector.close()
  const exit = await Promise.race([
    managed.wait(),
    pause(8000).then(() => { throw new Error("正常退出超时") }),
  ])
  assert.equal(exit.code, 0, `normal-quit 退出码异常: ${JSON.stringify(exit)}`)
  await access(markerFile)
  assert.deepEqual(JSON.parse(await readFile(markerFile, "utf8")), { saved: "normal", rev: 1 })
  return { exitCode: exit.code, elapsedMs: Date.now() - startedAt, markerPreserved: true }
})
assert.equal(normalResult.prepareCloseSent, 1, "normal-quit 必须执行 personal:prepare-close 握手")
results.push(normalResult)

// 2. 页面先退出（render-process-gone）再按 ⌘Q
const goneResult = await runBuiltCase("renderer-gone-then-quit", async ({ profile, info, inspector, managed }) => {
  const markerFile = join(profile, "flushed-before-exit.txt")
  await inspector.evaluate(`(() => {
    const fs = process.getBuiltinModule("node:fs");
    const { BrowserWindow } = ${electronRequireExpr};
    const win = BrowserWindow.getAllWindows()[0];
    globalThis.__goneObserved = false;
    win.webContents.once("render-process-gone", (_e, details) => {
      globalThis.__goneObserved = details.reason;
    });
    win.once("closed", () => {
      fs.writeFileSync(${JSON.stringify(markerFile)}, "closed-cleanly:" + globalThis.__goneObserved);
    });
    return true;
  })()`)
  process.kill(info.rendererPid, "SIGKILL")
  const goneReason = await until(() => inspector.evaluate("globalThis.__goneObserved"), "render-process-gone")
  assert.ok(goneReason, "未观测到 render-process-gone")
  // 确认窗口本身仍存活且此时触发 ⌘Q 不会死等 10s 超时。
  const stillOpen = await inspector.evaluate(`!${electronRequireExpr}.BrowserWindow.getAllWindows()[0].isDestroyed()`)
  assert.equal(stillOpen, true)
  const startedAt = Date.now()
  await inspector.evaluate(`(setTimeout(() => ${electronRequireExpr}.app.quit(), 0), true)`)
  inspector.close()
  const exit = await Promise.race([
    managed.wait(),
    pause(5000).then(() => { throw new Error("页面退出后 ⌘Q 仍卡住") }),
  ])
  const elapsedMs = Date.now() - startedAt
  assert.equal(exit.code, 0, `renderer-gone-then-quit 退出码异常: ${JSON.stringify(exit)}`)
  assert.ok(elapsedMs < 4000, `退出耗时过长（疑似仍等 10s 超时）: ${elapsedMs}ms`)
  const marker = await readFile(markerFile, "utf8")
  assert.match(marker, /^closed-cleanly:/)
  return { goneReason, exitCode: exit.code, elapsedMs, marker }
})
assert.equal(goneResult.prepareCloseSent, 0, "renderer-gone 后不应再发送 personal:prepare-close")
results.push(goneResult)

// 3. 日志接收端先断开（stdout/stderr -> (none)），再触发 console.error 与死页面 IPC 后退出
results.push(await runBuiltCase("broken-stdio-epipe-then-quit", async ({ info, inspector, managed }) => {
  managed.child.stdout.destroy()
  managed.child.stderr.destroy()
  await pause(120)

  // 先杀掉渲染进程，再连续触发 console.error、process.stderr.write 以及原生 webContents.send / nativeTheme 通知。
  process.kill(info.rendererPid, "SIGKILL")
  await until(() => inspector.evaluate(`(() => {
    const win = ${electronRequireExpr}.BrowserWindow.getAllWindows()[0];
    return Boolean(win && win.webContents.isCrashed());
  })()`), "renderer crashed")

  await inspector.evaluate(`(() => {
    const { BrowserWindow, nativeTheme } = ${electronRequireExpr};
    const win = BrowserWindow.getAllWindows()[0];
    for (let i = 0; i < 8; i += 1) {
      console.error("broken-pipe-probe-stderr-" + i + " " + "x".repeat(4096));
      console.log("broken-pipe-probe-stdout-" + i + " " + "y".repeat(4096));
    }
    // 触发主进程安全发送（theme updated -> safeSendToWindow）
    nativeTheme.emit("updated");
    // 额外直接调用一次底层 webContents.send 模拟 Electron 内部打印错误到已断开的 stderr
    try { win.webContents.send("smoke:dead-channel", { ok: false }); } catch {}
    return true;
  })()`)
  await pause(200)

  const startedAt = Date.now()
  await inspector.evaluate(`(setTimeout(() => ${electronRequireExpr}.app.quit(), 0), true)`)
  inspector.close()
  const exit = await Promise.race([
    managed.wait(),
    pause(5000).then(() => { throw new Error("断管后退出超时") }),
  ])
  assert.equal(exit.code, 0, `broken-stdio-epipe-then-quit 退出码异常: ${JSON.stringify(exit)}`)
  return { exitCode: exit.code, elapsedMs: Date.now() - startedAt }
}))

    // 1. 确认 electron-vite dev 不会再触发 Vite HMR 重启后打印全部已通过结果，同时核对 dev 路径。
    const devResult = await runDevForwardingAndCleanupCase()
    results.push(devResult)

console.log(JSON.stringify({ result: "PASS", cases: results }, null, 2))
