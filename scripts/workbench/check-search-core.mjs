/** HC-248 必要叶级检查：SQLite/worker、固定字节与真实 SDK 上传边界；不启动 Electron/服务或连接外部实例。 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { SearchIndexStore } from "../../desktop/src/main/search/index-store.ts"
import { SearchIndexClient } from "../../desktop/src/main/search/index-client.ts"
import { LocalReferenceStore } from "../../desktop/src/main/local-reference-store.ts"
import { visibleMessageText } from "../../desktop/src/main/search/visible-text.ts"
import { searchExcerpt, searchTerms } from "../../desktop/src/main/search/text.ts"
import { ConversationUploads } from "../../packages/collaboration-client/src/conversation-uploads.ts"
import { CollaborationClient } from "../../packages/collaboration-client/src/collaboration-client.ts"
import { projectSharedMessage } from "../../packages/collaboration-client/src/shared-message-projection.ts"

const root = await mkdtemp(join(tmpdir(), "hc248-core-"))
const id = suffix => `00000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`
const digest = text => createHash("sha256").update(text).digest("hex")
const revision = digest("source")
const document = (key, text, updatedAtMs = 1) => ({ key, sourceId: "local", revision, kind: "local_message", workspaceId: null, projectId: null,
  conversationId: id(1), title: "核对资料", text, updatedAtMs, historyTrimmed: false,
  locator: { kind: "local_message", conversationId: id(1), turnId: id(2), field: "user", itemIndex: null, sourceRevision: revision } })
const index = new SearchIndexStore(":memory:")
let worker, sdk
try {
  index.replace({ sourceId: "local", revision, documents: [document("a", '回调幂等 ＡＢＣ %_ a"b'), document("b", "幂等回调", 2)] })
  for (const query of ["幂", "幂等", "回调幂等", "abc", "%_", 'a"b', "回调 幂等"]) assert(index.query({ query }).items.length > 0, query)
  assert.equal(index.query({ query: "hidden-marker" }).items.length, 0)
  const first = index.query({ query: "幂等", limit: 1 })
  assert.equal(first.items[0].key, "b")
  assert.equal(index.query({ query: "幂等", limit: 1, after: first.nextAfter }).items[0].key, "a")
  assert.throws(() => index.query({ query: "另词", after: first.nextAfter }), /游标/)
  index.replace({ sourceId: "local", revision, documents: [document("a", "已替换正文")] })
  assert.equal(index.query({ query: "幂等" }).items.length, 0)
  const excerpt = searchExcerpt("😀ＡＢＣ 幂等", searchTerms("abc"))
  assert.equal(excerpt.snippet.slice(excerpt.matchRanges[0].start, excerpt.matchRanges[0].end), "ＡＢＣ")
  assert.equal(visibleMessageText("user", JSON.stringify({ text: "可见", hiddenPrompt: "隐藏哨兵" })), "可见")
  assert.equal(visibleMessageText("status", JSON.stringify({ text: "控制字段" })), null)
  worker = new SearchIndexClient(join(root, "search.sqlite"), new URL("../../desktop/src/main/search/index-worker.ts", import.meta.url))
  await worker.replace({ sourceId: "local", revision, documents: [document("worker", "线程中的中文检索")] })
  assert.equal((await worker.query({ query: "中文" })).items[0].key, "worker")

  let source = { title: "固定材料", text: "正文😀原文", revision: digest("original") }
  const references = new LocalReferenceStore(join(root, "account"), { current: () => true, resolve: async () => source, available: async () => true })
  const locator = { kind: "local_message", conversationId: id(1), turnId: id(2), field: "user", itemIndex: null, sourceRevision: source.revision }
  const material = await references.create({ locator, range: null })
  source = { ...source, text: "后来变化", revision: digest("changed") }
  assert.equal((await references.read(material.referenceId)).text, "正文😀原文")
  await assert.rejects(references.create({ locator, range: null }), /已变化/)
  source = { ...source, text: "字".repeat(22000) }
  await assert.rejects(references.create({ locator: { ...locator, sourceRevision: source.revision }, range: null }), /64 KiB/)
  await references.removeConversation(id(1))
  assert.equal(await references.read(material.referenceId), null)

  const raw = { type: "user", occurredAtMs: 1, payload: JSON.stringify({ text: "在 /我的目录 工作", referenceIds: [id(3), `knowledge:${id(4)}:${id(5)}`, `local:${id(6)}`], hiddenPrompt: "HC248-HIDDEN-SENTINEL" }) }
  assert.deepEqual(projectSharedMessage(projectSharedMessage(raw)), projectSharedMessage(raw))
  const captured = [], watermarks = new Map()
  const envelope = body => new Response(JSON.stringify({ returnCode: "SUC0000", errorMsg: "", body }), { headers: { "Content-Type": "application/json" } })
  sdk = new CollaborationClient("http://127.0.0.1:18748", async (url, options) => {
    if (String(url).endsWith("/api/v1/auth/csrf")) return envelope({ headerName: "X-CSRF-TOKEN", token: "isolated-token" })
    assert(String(url).endsWith("/sync"), "不得请求 history 或其他正文来源")
    const request = JSON.parse(options.body)
    captured.push(request)
    const conversationId = String(url).split("/").at(-2)
    const through = request.messages.at(-1)?.sequence ?? watermarks.get(conversationId) ?? 0
    watermarks.set(conversationId, through)
    return envelope({ syncedSequence: through })
  })
  const scope = { accountId: "a".repeat(32), workspaceId: id(11), projectId: id(12), conversationId: id(13) }
  const port = { watermark: async key => ({ ok: true, value: watermarks.get(key.conversationId) ?? 0 }),
    upload: (key, request, signal) => sdk.syncConversation(key.workspaceId, key.projectId, key.conversationId, request, signal) }
  const queueRoot = join(root, "uploads"), queue = new ConversationUploads(queueRoot, port, () => {})
  await queue.enqueue(scope, { turnId: id(14), userText: "在 /我的目录 工作", reply: "正常回复", referenceIds: [id(3), `local:${id(6)}`], acceptedAtMs: 1, completedAtMs: 2 })
  queue.useAccount(scope.accountId)
  assert((await queue.confirmThrough(scope, [id(14)], AbortSignal.timeout(5000))).ok)
  queue.useAccount(null); await queue.flush()
  assert((await sdk.syncConversation(scope.workspaceId, scope.projectId, id(15), { messages: [{ ...raw, sequence: 1 }] })).ok)
  const diskScope = { ...scope, conversationId: id(16) }, diskRoot = join(root, "retry")
  await mkdir(join(diskRoot, scope.accountId), { recursive: true })
  await writeFile(join(diskRoot, scope.accountId, diskScope.conversationId + ".json"), JSON.stringify({ scope: diskScope, turns: [{ turnId: id(17), shareMode: "full", messages: [raw], briefText: "简报" }] }))
  const retry = new ConversationUploads(diskRoot, port, () => {})
  retry.useAccount(scope.accountId)
  assert((await retry.confirmThrough(diskScope, [id(17)], AbortSignal.timeout(5000))).ok)
  retry.useAccount(null); await retry.flush()
  for (const request of captured) {
    const encoded = JSON.stringify(request)
    assert(!encoded.includes("local:")); assert(!encoded.includes("HC248-HIDDEN-SENTINEL"))
    assert.equal(JSON.parse(request.messages[0].payload).text, "在 /我的目录 工作")
  }
  const confirmation = JSON.parse(await readFile(join(diskRoot, scope.accountId, "confirmed", diskScope.conversationId + ".json"), "utf8"))
  const sent = captured.at(-1).messages.map(({ sequence, ...message }) => message)
  assert.equal(confirmation.turns[id(17)].contentSha256, digest(JSON.stringify(sent)))
  console.log("HC-248 core passed: SQLite/worker Chinese literal query, original offsets, replacement/cursor, fixed bytes, enqueue/replay/disk-retry actual wire and confirmation hash")
} finally {
  sdk?.dispose(); await worker?.close(); index.close(); await rm(root, { recursive: true, force: true })
}
