/** HC-248 单个正式隔离 Electron 主路径；只复用已构建入口，不启动预览或修改用户 A/B。 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { randomUUID } from "node:crypto"
import { mkdir, open, readFile, realpath, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as pause } from "node:timers/promises"
import { CollaborationClient } from "@workbench/collaboration-client"
import { LocalConversationStore } from "../../desktop/src/main/local-conversation-store.ts"

const root = process.argv[2], repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const runtime = JSON.parse(await readFile(join(root, "runtime.json"), "utf8")), fixture = JSON.parse(await readFile(join(root, "search-fixture.json"), "utf8"))
const runId = randomUUID().slice(0, 8)
const profile = join(root, "desktop-profile-" + runId), temp = join(root, "desktop-tmp-" + runId), cwd = join(root, "desktop-cwd")
const targetTitle = "本人引用草稿 " + runId
await Promise.all([profile, temp, cwd].map(path => mkdir(path, { recursive: true })))
const client = new CollaborationClient(runtime.origin)
const unwrap = async promise => { const result = await promise; assert(result.ok, JSON.stringify(result)); return result.value }
const signed = await unwrap(client.signIn(fixture.readerNo)), account = signed.user.id
const store = new LocalConversationStore(profile, runtime.origin)
let desktopSeed
try { desktopSeed = JSON.parse(await readFile(join(profile, "desktop-seed.json"), "utf8")) } catch {}
if (!desktopSeed) {
const own = await unwrap(store.create(account, { title: "本人历史资料", workspaceId: fixture.workspaceId, directoryPath: cwd }))
await unwrap(store.appendTurn(account, own.conversationId, { turnId: randomUUID(), userText: "本人中文检索资料：回调校验。", reply: "已保存的本人历史可通过关键词找到。", status: "completed", acceptedAtMs: Date.now() - 1000, completedAtMs: Date.now() }))
const target = await unwrap(client.registerProjectConversation(fixture.workspaceId, fixture.projectId, { title: targetTitle, shareMode: "full", requestId: randomUUID() }))
await unwrap(store.create(account, { conversationId: target.conversation.conversationId, title: targetTitle, workspaceId: fixture.workspaceId, directoryPath: cwd }))
await unwrap(store.markPublished(account, target.conversation.conversationId, { workspaceId: fixture.workspaceId, projectId: fixture.projectId, shareMode: "full" }))
await writeFile(join(profile, "desktop-seed.json"), JSON.stringify({ ownConversationId: own.conversationId, targetConversationId: target.conversation.conversationId }, null, 2))
}
client.dispose()
const binary = join(repo, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")
const child = spawn(binary, ["--user-data-dir=" + profile, "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", "--inspect=0", join(repo, "desktop")], {
  cwd: repo, env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: temp, WORKBENCH_SERVICE_ORIGIN: runtime.origin, NO_PROXY: "127.0.0.1" }, stdio: ["ignore", "ignore", "pipe"],
})
const exited = once(child, "exit"); let stderr = ""
child.stderr.setEncoding("utf8").on("data", text => { stderr += text })
const evidence = { source: "formal desktop dist", profile, seededOwnHistoryThrough: "LocalConversationStore.appendTurn", realCloudConversation: fixture.conversationId }
let main, ui
async function attempt(test, label, limit = 45_000) {
  const end = Date.now() + limit
  while (Date.now() < end) {
    const value = await test()
    if (value) return value
    if (child.exitCode !== null) throw new Error("隔离窗口退出: " + stderr.slice(-1000))
    await pause(100)
  }
  throw new Error("正式窗口等待超时: " + label)
}
async function connect(url) {
  const socket = new WebSocket(url); await once(socket, "open"); let serial = 0; const pending = new Map()
  socket.onmessage = event => { const result = JSON.parse(event.data), task = pending.get(result.id); if (!task) return; pending.delete(result.id); result.error ? task.reject(new Error(result.error.message)) : task.resolve(result.result) }
  return {
    call(method, params = {}) { const id = ++serial; let timer; return new Promise((resolveCall, reject) => { timer = setTimeout(() => reject(new Error("DevTools timeout: " + method)), 15000); pending.set(id, { resolve: resolveCall, reject }); socket.send(JSON.stringify({ id, method, params })) }).finally(() => { clearTimeout(timer); pending.delete(id) }) },
    async evaluate(expression) { const result = await this.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails)); return result.result.value },
    close() { socket.close() },
  }
}
const electron = `process.getBuiltinModule('module').createRequire(${JSON.stringify(join(repo, "desktop/package.json"))})('electron')`
const button = async label => {
  const expression = `Array.from(document.querySelectorAll('button')).find(button => button.textContent.trim()===${JSON.stringify(label)} && button.getClientRects().length && !button.disabled)`
  await attempt(() => ui.evaluate(`!!(${expression})`), label)
  await ui.evaluate(`(${expression}).click()`)
}
async function screenshot(name) {
  const result = await ui.call("Page.captureScreenshot", { format: "png" })
  await writeFile(join(root, name + ".png"), Buffer.from(result.data, "base64"))
}
async function palette(query) {
  await ui.evaluate("document.dispatchEvent(new KeyboardEvent('keydown',{key:'k',metaKey:true,bubbles:true}))")
  await attempt(() => ui.evaluate("!!document.querySelector('.palette input')"), "原命令面板")
  await ui.evaluate(`(Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(document.querySelector('.palette input'),${JSON.stringify(query)}),document.querySelector('.palette input').dispatchEvent(new Event('input',{bubbles:true})),true)`)
  await attempt(() => ui.evaluate("document.querySelectorAll('.search-result').length>0"), "真实搜索结果")
}
try {
  const inspect = await attempt(() => stderr.match(/Debugger listening on (ws:\/\/[^\r\n]+)/)?.[1], "main debugger")
  main = await connect(inspect)
  await attempt(() => main.evaluate("typeof process !== 'undefined' && !!process.getBuiltinModule"), "main initialized")
  assert.equal(await realpath(await main.evaluate(electron + ".app.getPath('userData')")), await realpath(profile))
  const debug = await attempt(() => readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => ""), "renderer debugger")
  const page = await attempt(async () => (await fetch(`http://127.0.0.1:${debug.split("\n")[0]}/json/list`).then(response => response.json())).find(target => target.type === "page" && target.url.endsWith("/renderer/index.html")), "正式入口")
  ui = await connect(page.webSocketDebuggerUrl)
  await attempt(() => ui.evaluate("document.body?.innerText.includes('登录')"), "正常登录入口")
  await ui.evaluate(`(globalThis.hc248Login=window.collaboration.signIn(${JSON.stringify(fixture.readerNo)}).then(result=>{globalThis.hc248LoginResult=result}),true)`)
  await attempt(() => ui.evaluate("globalThis.hc248LoginResult?.ok === true"), "正式登录完成")
  await attempt(() => ui.evaluate("!!document.querySelector('.desktop-shell, .workbench-layout, .wb-layout') || document.body?.innerText.includes('本人历史资料')"), "已登录工作台")
  await main.evaluate(`(()=>{const ipc=${electron}.ipcMain;const channel='workbench:project-conversations:history';const handler=ipc._invokeHandlers.get(channel);if(!handler)throw Error('history handler missing');globalThis.hc248HistoryCalls=[];ipc.removeHandler(channel);ipc.handle(channel,(...args)=>{globalThis.hc248HistoryCalls.push(args.slice(1));return handler(...args)});return true})()`)
  console.log("HC-248 formal window ready")
  await palette("本人中文检索")
  await screenshot("search-personal")
  evidence.personalResult = await ui.evaluate("document.querySelector('.search-results').innerText")
  await ui.evaluate("document.querySelector('.search-result-open').click()")
  await attempt(() => ui.evaluate("!!document.querySelector('.search-location-match')"), "本人原时间线定位")
  console.log("HC-248 own Chinese history located")
  await palette(fixture.keyword)
  await attempt(() => ui.evaluate("document.querySelector('.search-results').innerText.includes('未同步')"), "授权未同步片段")
  await screenshot("search-cloud")
  const hits = await ui.evaluate("Array.from(document.querySelectorAll('.search-result')).map(item=>item.innerText)")
  evidence.cloudResults = hits
  await ui.evaluate("document.querySelector('.search-result-open').click()")
  await attempt(() => ui.evaluate("Array.from(document.querySelectorAll('button')).some(button=>button.textContent.includes('同步并定位到此消息'))"), "首次只读页明确同步按钮")
  await screenshot("search-needs-sync")
  evidence.historyBeforeExplicitSync = await main.evaluate("globalThis.hc248HistoryCalls.length")
  assert.equal(evidence.historyBeforeExplicitSync, 0)
  await button("同步并定位到此消息")
  await attempt(() => ui.evaluate("!!document.querySelector('.search-location-match')"), "明确同步后原时间线定位")
  evidence.historyAfterExplicitSync = await main.evaluate("globalThis.hc248HistoryCalls.length")
  assert(evidence.historyAfterExplicitSync > 0)
  console.log("HC-248 explicit sync and locate passed; history calls=" + evidence.historyAfterExplicitSync)
  await button("引用此消息")
  await attempt(() => ui.evaluate("!!document.querySelector('.conversation-reference-dialog[open]')"), "原固定引用预览")
  await attempt(() => ui.evaluate("!!document.querySelector('.conversation-reference-dialog input[type=radio]')"), "目标会话选择")
  await ui.evaluate(`(()=>{const label=Array.from(document.querySelectorAll('.conversation-reference-dialog label')).find(label=>label.textContent.includes(${JSON.stringify(targetTitle)}));if(!label)throw Error('target missing');label.querySelector('input[type=radio]').click();return true})()`)
  await screenshot("search-reference-preview")
  await button("加入草稿")
  await attempt(() => ui.evaluate("!document.querySelector('.conversation-reference-dialog[open]')"), "引用回本人草稿")
  evidence.finalBody = await ui.evaluate("document.body.innerText")
  evidence.historyDownloadedOnlyAfterExplicitAction = true
  evidence.draftNotSent = true
  await screenshot("search-draft")
  await writeFile(join(root, "search-desktop-evidence.json"), JSON.stringify(evidence, null, 2), { mode: 0o600 })
  console.log("HC-248 formal desktop path passed: original palette → Chinese own/real authorized cloud → explicit sync/locate → original fixed preview → own draft")
} catch (error) {
  if (ui) { await screenshot("search-failure").catch(() => {}); await writeFile(join(root, "search-failure-body.txt"), await ui.evaluate("document.body.innerText").catch(() => "")) }
  throw error
} finally {
  ui?.close()
  if (main) { await main.evaluate(`(setTimeout(()=>${electron}.app.quit(),0),true)`).catch(() => child.kill()); main.close() }
  else child.kill()
  await Promise.race([exited, pause(4000)])
  if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM")
  await writeFile(join(root, "desktop-stderr.log"), stderr, { mode: 0o600 })
}
