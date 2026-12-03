/** HC-245：真实stdio进程内，只重建目标原生会话；配置相同、选择与历史、失败边界。 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { LocalAcpHost, type LocalAcpSession, type LocalAcpEvent } from "../dist/index.js"
const fixture = `
const fs=require('node:fs'),{createInterface}=require('node:readline');let seq=0;const sessions=new Map();
const out=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\\n');
const config=s=>[{id:'model',category:'model',name:'模型',type:'select',currentValue:s.model,options:(s.drop?['m1']:['m1','m2']).map(value=>({value,name:value}))},{id:'execution',category:'mode',name:'模式',type:'select',currentValue:s.mode,options:['work','plan'].map(value=>({value,name:value}))}];
createInterface({input:process.stdin}).on('line',line=>{const {id,method,params}=JSON.parse(line);fs.appendFileSync(process.env.TRACE,JSON.stringify({pid:process.pid,method,params})+'\\n');
if(method==='initialize')return out({id,result:{protocolVersion:params.protocolVersion,authMethods:[],agentCapabilities:{mcpCapabilities:{http:true},sessionCapabilities:{resume:{},close:{}}}}});
if(method==='session/new'){const sessionId='n-'+process.pid+'-'+(++seq),s={model:'m1',mode:'work',drop:params.mcpServers.some(x=>x.url?.includes('without-model'))};sessions.set(sessionId,s);return out({id,result:{sessionId,configOptions:config(s)}})}
if(method==='session/set_config_option'){const s=sessions.get(params.sessionId);s[params.configId==='model'?'model':'mode']=params.value;return out({id,result:{configOptions:config(s)}})}
if(method==='session/close'){sessions.delete(params.sessionId);return out({id,result:{}})}
if(method==='session/prompt'){if(!sessions.has(params.sessionId))return out({id,error:{code:-32602,message:'wrong session'}});out({method:'session/update',params:{sessionId:params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ok'}}}});return out({id,result:{stopReason:'end_turn'}})}
});`
const setup = (url: string) => ({
  mcpServers: [{ type: "http" as const, name: "team-example", url, headers: [] }],
})
async function send(s: LocalAcpSession, text: string) {
  return new Promise<LocalAcpEvent>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("prompt timeout")), 3000)
    const stop = s.subscribe((e) => {
      if (["completed", "failed"].includes(e.type)) {
        stop()
        clearTimeout(timer)
        resolve(e)
      }
    })
    const r = s.sendPrompt([{ type: "text", text }], [{ type: "text", text: "HISTORY_ONCE" }])
    if (r.status !== "accepted") {
      stop()
      clearTimeout(timer)
      reject(new Error(r.reason))
    }
  })
}
test("相同最终配置无操作；仅目标重建，监听/模型模式保留，历史与prompt只一次", async () => {
  const root = await mkdtemp(join(tmpdir(), "hc245-runtime-")),
    trace = join(root, "trace")
  const host = new LocalAcpHost(
    { executable: process.execPath, args: ["-e", fixture], env: { ...process.env, TRACE: trace } },
    { shareProcessPerWorkspace: true, bindingDirectory: join(root, "bindings"), idleTimeoutMs: 0 },
  )
  try {
    const scope = { accountId: "me", workspaceId: "w", projectId: null, conversationId: "one" }
    const a = await host.bind(scope, root, setup("http://127.0.0.1:48006/one")),
      b = await host.bind({ ...scope, conversationId: "two" }, root)
    await a.connect()
    await b.connect()
    const old = a.getState().sessionId,
      other = b.getState().sessionId
    let resets = 0,
      texts = 0
    a.subscribeSession((e) => {
      if (e.type === "session-reset") {
        resets++
        assert.equal(e.reason, "session-configuration-changed")
      }
    })
    a.subscribe((e) => {
      if (e.type === "text-delta") texts++
    })
    await a.setConfigOption("model", "m2")
    await a.setMode("plan")
    await a.reconfigureSession({
      ...setup("http://127.0.0.1:48006/one"),
      mcpServers: [
        ...setup("http://127.0.0.1:48006/one").mcpServers,
        { type: "sse", name: "unsupported", url: "https://example.invalid/events", headers: [] },
      ],
    })
    assert.equal(a.getState().sessionId, old)
    assert.equal(resets, 0)
    const pending = a.reconfigureSession(setup("http://127.0.0.1:48006/two"))
    assert.equal(a.send("racing").status, "rejected")
    await pending
    assert.notEqual(a.getState().sessionId, old)
    assert.equal(b.getState().sessionId, other)
    assert.equal(a.getState().configOptions.find((x) => x.id === "model")?.currentValue, "m2")
    assert.equal(a.getState().currentModeId, "plan")
    assert.equal(resets, 1)
    await send(a, "USER_ONCE")
    await send(a, "NEXT")
    await send(b, "OTHER_CONTINUES")
    assert.equal(texts, 2)
    const events = (await readFile(trace, "utf8"))
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x))
    assert.equal(new Set(events.map((e) => e.pid)).size, 1)
    const prompts = events.filter((e) => e.method === "session/prompt")
    assert.equal(prompts.length, 3)
    const text = prompts.flatMap((e) => e.params.prompt.map((x: { text?: string }) => x.text)).join("\n")
    assert.equal(text.match(/HISTORY_ONCE/g)?.length, 1)
    assert.equal(text.match(/USER_ONCE/g)?.length, 1)
    assert.ok(!events.some((e) => e.method === "session/load" || e.method === "session/resume"))
    await assert.rejects(a.reconfigureSession(setup("http://127.0.0.1:48006/without-model")), /重新选择/)
    assert.equal(a.send("must-not-send").status, "rejected")
    await a.setConfigOption("model", "m1")
    await send(a, "AFTER_RESELECT")
    await assert.rejects(a.reconfigureSession(setup("file:///invalid")))
    assert.equal(a.send("must-not-use-old").status, "rejected")
    await send(b, "OTHER_STILL_OK")
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})
