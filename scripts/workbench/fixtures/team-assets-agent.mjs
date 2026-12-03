/** HC-245隔离冒烟用受控ACP进程：只按合成HC245_消息读取Skill/资源及调用ping，无模型/脚本执行。 */
import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"
const log = (data) =>
  appendFileSync(process.env.HC245_TRACE, JSON.stringify({ pid: process.pid, ...data }) + "\n")
const out = (data) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n")
let serial = 0,
  callSerial = 0,
  firstToken
const sessions = new Map()
const config = (s) => [
  {
    id: "model",
    name: "演示模型",
    category: "model",
    type: "select",
    currentValue: s.model,
    options: ["m1", "m2"].map((value) => ({ value, name: value })),
  },
  {
    id: "mode",
    name: "演示模式",
    category: "mode",
    type: "select",
    currentValue: s.mode,
    options: ["work", "plan"].map((value) => ({ value, name: value })),
  },
]
async function rpc(server, method, params) {
  const r = await fetch(server.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...Object.fromEntries(server.headers.map((h) => [h.name, h.value])),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++callSerial, method, params }),
  })
  if (!r.ok) throw new Error("MCP HTTP " + r.status)
  const x = await r.json()
  if (x.error || x.result?.isError) throw new Error("MCP业务拒绝")
  return x.result?.structuredContent ?? x.result
}
async function tool(connection, name, args) {
  const result = await rpc(connection, "tools/call", { name, arguments: args })
  return result
}
createInterface({ input: process.stdin }).on("line", async (line) => {
  let frame
  try {
    frame = JSON.parse(line)
  } catch {
    return
  }
  const { id, method, params } = frame
  try {
    if (method === "initialize")
      return out({
        id,
        result: {
          protocolVersion: params.protocolVersion,
          authMethods: [],
          agentInfo: { name: "hc245-controlled-acp", version: "1" },
          agentCapabilities: {
            mcpCapabilities: { http: true },
            sessionCapabilities: { close: {}, resume: {} },
          },
        },
      })
    if (method === "session/new") {
      const sessionId = "hc245-" + process.pid + "-" + ++serial,
        context = params.mcpServers.find((s) => s.name === "workbench-context"),
        token = context?.headers.find((h) => h.name === "Authorization")?.value
      firstToken ??= token
      sessions.set(sessionId, { servers: params.mcpServers, model: "m1", mode: "work" })
      log({
        kind: "new",
        sessionId,
        serverNames: params.mcpServers.map((s) => s.name),
        contextTokenMatchesFirst: token === firstToken,
      })
      return out({ id, result: { sessionId, configOptions: config(sessions.get(sessionId)) } })
    }
    if (method === "session/set_config_option") {
      const s = sessions.get(params.sessionId)
      s[params.configId] = params.value
      return out({ id, result: { configOptions: config(s) } })
    }
    if (method === "session/close") {
      sessions.delete(params.sessionId)
      log({ kind: "close", sessionId: params.sessionId })
      return out({ id, result: {} })
    }
    if (method === "session/prompt") {
      const s = sessions.get(params.sessionId)
      if (!s) throw new Error("unknown session")
      const text = params.prompt.filter((b) => b.type === "text").map((b) => b.text),
        marker = text.find((t) => /^HC245_/.test(t)) ?? "unmarked"
      const context = s.servers.find((x) => x.name === "workbench-context"),
        token = context?.headers.find((h) => h.name === "Authorization")?.value
      log({
        kind: "prompt",
        sessionId: params.sessionId,
        marker,
        contextTokenMatchesFirst: token === firstToken,
        historyBlocks: text.filter(
          (t) => t.includes("定稿历史引用") || t.includes("本机前情") || t.includes("本机会话历史") || t.includes("此前"),
        ).length,
        skillDirectoryBlocks: text.filter((t) => t.includes("本轮团队技能目录")).length,
        memoryBlocks: text.filter((t) => t.includes("<本机记忆")).length,
        serverNames: s.servers.map((x) => x.name),
      })
      const notify = (toolCallId, title, status, rawInput, rawOutput) =>
        out({
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
              toolCallId,
              title,
              kind: "other",
              status,
              ...(rawInput ? { rawInput } : {}),
              ...(rawOutput
                ? {
                    rawOutput,
                    content: [
                      {
                        type: "content",
                        content: { type: "text", text: JSON.stringify(rawOutput) },
                      },
                    ],
                  }
                : {}),
            },
          },
        })
      if (context) {
        await rpc(context, "initialize", {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "hc245-fixture", version: "1" },
        })
        const list = await tool(context, "list_team_skills", {})
        for (const item of list.items) {
          for (const path of ["SKILL.md", "references/guide.txt"]) {
            const tid = "read-" + ++callSerial
            notify(tid, "读取团队技能 " + path, "in_progress", {
              referenceId: item.referenceId,
              path,
            })
            const body = await tool(context, "read_team_skill", {
              referenceId: item.referenceId,
              path,
            })
            log({
              kind: "skill",
              sessionId: params.sessionId,
              referenceId: body.referenceId,
              path: body.path,
              sha256: body.sha256,
              textBytes: Buffer.byteLength(body.text),
              markerSeen:
                body.text.includes("HC245_SKILL_") || body.text.includes("HC245_RESOURCE_"),
            })
            notify(tid, "读取团队技能 " + path, "completed", null, body)
          }
        }
      }
      for (const target of s.servers.filter((x) => x.name.startsWith("team-"))) {
        await rpc(target, "initialize", {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "hc245-fixture", version: "1" },
        })
        const tid = "ping-" + ++callSerial
        notify(tid, "受控团队MCP ping", "in_progress", {
          serverName: target.name,
          toolName: "ping",
        })
        const result = await tool(target, "ping", { marker })
        log({
          kind: "mcp-success",
          sessionId: params.sessionId,
          serverName: target.name,
          marker,
          result: result.ok === true,
        })
        notify(tid, "受控团队MCP ping", "completed", null, result)
      }
      out({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `${marker}：已按当前配置读取团队技能/受限资源并调用可用的受控MCP。`,
            },
          },
        },
      })
      return out({ id, result: { stopReason: "end_turn" } })
    }
    if (id !== undefined)
      out({ id, error: { code: -32601, message: "Unsupported fixture method" } })
  } catch {
    log({ kind: "failure", method, sessionId: params?.sessionId })
    if (id !== undefined)
      out({ id, error: { code: -32603, message: "Controlled asset fixture failed" } })
  }
})
