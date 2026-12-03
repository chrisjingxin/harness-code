/** HC-245受控HTTP MCP：仅无副作用ping，实际验证合成凭据；日志不记录请求头或秘密。 */
import { createServer } from "node:http"
import { appendFileSync } from "node:fs"
const server = createServer(async (req, res) => {
  if (req.url != "/mcp" || req.headers.authorization !== "synthetic-hc245-local-only") {
    res.writeHead(401).end()
    return
  }
  let text = ""
  for await (const bytes of req) text += bytes
  let r
  try {
    r = JSON.parse(text)
  } catch {
    res.writeHead(400).end()
    return
  }
  const reply = (result) => {
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id: r.id, result }))
  }
  if (r.method === "initialize")
    return reply({
      protocolVersion: "2025-03-26",
      serverInfo: { name: "hc245-ping", version: "1" },
      capabilities: { tools: {} },
    })
  if (r.method === "tools/list")
    return reply({ tools: [{ name: "ping", inputSchema: { type: "object" } }] })
  if (r.method === "tools/call" && r.params?.name === "ping") {
    const result = { ok: true, marker: r.params.arguments?.marker }
    appendFileSync(
      process.env.HC245_MCP_TRACE,
      JSON.stringify({ kind: "actual-ping", ...result }) + "\n",
    )
    return reply({
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
    })
  }
  res.writeHead(405).end()
})
server.listen(48005, "127.0.0.1", () => process.stdout.write("HC245_MCP_READY\n"))
process.on("SIGTERM", () => server.close(() => process.exit()))
