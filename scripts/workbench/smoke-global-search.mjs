/** 真实隔离 cluster 的一次必要搜索 API 路径；与正式桌面复用同一来源，不测试全权限/性能矩阵。 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { CollaborationClient } from "@workbench/collaboration-client"

const [origin, root, action] = process.argv.slice(2)
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
assert(["seed", "verify"].includes(action))
const unwrap = async promise => { const result = await promise; assert(result.ok, JSON.stringify(result)); return result.value }
const sourceOwner = new CollaborationClient(origin), reader = new CollaborationClient(origin), denied = new CollaborationClient(origin)
const workspaceId = "00000000-0000-4000-8000-0000000000c1", projectId = "00000000-0000-4000-8000-0000000000a1"
const keyword = "中文回调幂等", secret = "不应命中的隐藏哨兵HC248"
try {
  await unwrap(sourceOwner.signIn("80278668")); await unwrap(reader.signIn("80278667")); await unwrap(denied.signIn("80278670"))
  if (action === "seed") {
    const created = await unwrap(sourceOwner.registerProjectConversation(workspaceId, projectId, { title: "授权共享资料", shareMode: "full", requestId: randomUUID() }))
    const conversationId = created.conversation.conversationId
    await unwrap(sourceOwner.syncConversation(workspaceId, projectId, conversationId, {
      messages: [
        { sequence: 1, type: "user", occurredAtMs: Date.now(), payload: JSON.stringify({ text: "请复核服务端方案。", hiddenPrompt: secret, referenceIds: [`local:${randomUUID()}`] }) },
        { sequence: 2, type: "assistant", occurredAtMs: Date.now(), payload: JSON.stringify({ text: `本条正式定稿包含${keyword}处理，使用稳定业务键避免重复记账。` }) },
      ], brief: { status: "idle", briefSource: "rule", briefText: "方案已复核。" },
    }))
    const before = await unwrap(reader.search({ query: keyword, types: ["shared_message"] }))
    assert.equal(before.sources.find(source => source.source === "shared_message").state, "updating")
    await writeFile(join(root, "search-fixture.json"), JSON.stringify({ workspaceId, projectId, conversationId, keyword, sequence: 2, sourceOwnerNo: "80278668", readerNo: "80278667" }, null, 2), { mode: 0o600 })
    console.log("HC-248 seed: real API finalized upload; unprepared projection reports updating")
  } else {
    const fixture = JSON.parse(await readFile(join(root, "search-fixture.json"), "utf8"))
    const runtime = JSON.parse(await readFile(join(root, "runtime.json"), "utf8"))
    assert.equal(new URL(runtime.esOrigin).hostname, "127.0.0.1")
    const refreshed = await fetch(runtime.esOrigin + "/_refresh", { method: "POST" }); assert(refreshed.ok)
    const cachedSource = { workspaceId, projectId, conversationId: fixture.conversationId }
    const startedAt = performance.now()
    const found = await unwrap(reader.search({ query: keyword, types: ["shared_message"], cachedSources: [cachedSource] }))
    const elapsedMs = Math.round(performance.now() - startedAt)
    const group = found.groups.find(item => item.source === "shared_message")
    assert.equal(found.sources.find(source => source.source === "shared_message").state, "ready")
    const hit = group.items.find(item => item.locator.kind === "shared_message" && item.locator.conversationId === fixture.conversationId && item.locator.sequence === 2)
    assert(hit && hit.snippet.includes(keyword), JSON.stringify(found))
    assert([...hit.snippet].length <= 160); assert(hit.matchRanges.length > 0)
    assert.deepEqual(found.authorizedCachedSources, [cachedSource])
    const inaccessible = await unwrap(denied.search({ query: keyword, types: ["shared_message"], cachedSources: [cachedSource] }))
    assert.equal(inaccessible.groups.flatMap(item => item.items).length, 0)
    assert.deepEqual(inaccessible.authorizedCachedSources, [])
    const explicitDenied = await denied.search({ query: keyword, workspaceId, projectId, types: ["shared_message"] })
    assert(!explicitDenied.ok && explicitDenied.error.code === "RESOURCE_NOT_FOUND")
    const hidden = await unwrap(reader.search({ query: secret, types: ["shared_message"] }))
    assert.equal(hidden.groups.flatMap(item => item.items).length, 0)
    const evidence = { realCluster: true, explicitMaintenance: ["inspect", "prepare", "reproject"], query: keyword,
      conversationId: fixture.conversationId, sequence: 2, hitSnippet: hit.snippet, elapsedMs,
      authorizedCache: true, projectNonmemberDenied: true, hiddenPayloadExcluded: true }
    await writeFile(join(root, "search-api-evidence.json"), JSON.stringify(evidence, null, 2), { mode: 0o600 })
    console.log(JSON.stringify(evidence))
  }
} finally { sourceOwner.dispose(); reader.dispose(); denied.dispose() }
