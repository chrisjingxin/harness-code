/**
 * 历史缺陷属性测试（Property-Based Testing）— `@workbench/local-core`
 *
 * 将历史存储容量、路径沙箱、全序比较与并发线性化缺陷转化为自动 Shrink 属性测试：
 * - INV-2 & 详情折叠: enforceDetailBudget 对任意轮次与超长 failure/userText/reply 严格 <= 4 MiB
 * - 10cc822e, 69bb4d7c (HC-239): enforceConversationBudget 严格 <= SAFE_CACHE_BYTES 且保留最新后缀、不改草稿
 * - f924abcd (HC-226), 99361524 (HC-224): validRelativePath & contains 严格拦截路径逃逸与前缀混淆
 * - compareProjectEntries: 严格弱序（非自反、反对称、传递性）
 * - INV-3: PersonalStore.conversationPromptQueue 并发线性化且 flush() 覆盖等待
 */
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fc } from "./pbt-helper.ts"
import {
  enforceConversationBudget,
  enforceDetailBudget,
  MAX_CONVERSATION_DETAIL_BYTES,
  PersonalStore,
  LocalConversationStore,
  type LocalIdentityProvider,
} from "../src/index.ts"
import { compareProjectEntries } from "../src/workspace/files.ts"
import { contains, validRelativePath } from "../src/workspace/root.ts"

const ACCOUNT_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111"
const CONV_ID = "22222222-2222-4222-8222-222222222222"

test("PBT [INV-2]: enforceDetailBudget 对任意随机轮次及超大 failure 字段严格守住 4 MiB 上限且单调保序", () => {
  const turnArb = fc.record({
    idx: fc.integer(0, 40),
    userBytes: fc.integer(10, 35_000),
    replyBytes: fc.integer(10, 35_000),
    failureBytes: fc.oneOf(fc.constant(0), fc.integer(10, 40_000)),
  })

  fc.assert(
    fc.record({
      turns: fc.array(turnArb, { minLength: 1, maxLength: 18 }),
      hugeFailureTurn: fc.boolean(),
    }),
    ({ turns, hugeFailureTurn }) => {
      const detailTurns = turns.map((t, i) => ({
        turnId: `t-${i}`,
        sequenceStart: i * 2 + 1,
        sequenceEnd: i * 2 + 2,
        userText: "u".repeat(t.userBytes),
        reply: "r".repeat(t.replyBytes),
        status: (t.failureBytes > 0 ? "failed" : "completed") as "failed" | "completed",
        ...(t.failureBytes > 0 ? { failure: "e".repeat(t.failureBytes) } : {}),
        acceptedAtMs: 1_700_000_000_000 + i,
        completedAtMs: 1_700_000_000_100 + i,
      }))
      if (hugeFailureTurn) {
        // 注入单个超过 4 MiB 的 failure（历史 INV-2 反例场景，含多轮以便验证裁剪与折叠）
        detailTurns.push({
          turnId: "t-huge",
          sequenceStart: 999,
          sequenceEnd: 1000,
          userText: "hi",
          reply: "fail",
          status: "failed",
          failure: "F".repeat(4_300_000),
          acceptedAtMs: 1_700_000_999_000,
          completedAtMs: 1_700_000_999_100,
        })
      }

      const out = enforceDetailBudget({
        version: 1,
        conversationId: CONV_ID,
        nextSequence: 2001,
        turns: detailTurns,
      })

      assert.ok(Buffer.byteLength(JSON.stringify(out), "utf8") <= MAX_CONVERSATION_DETAIL_BYTES)
      // 保留的轮次序号必须严格递增，且必包含原始序列的尾部最新轮次
      for (let i = 1; i < out.turns.length; i++) {
        assert.ok(out.turns[i]!.sequenceStart > out.turns[i - 1]!.sequenceStart)
      }
      if (out.turns.length > 0) {
        assert.equal(out.turns.at(-1)!.turnId, detailTurns.at(-1)!.turnId)
      }
    },
    { numRuns: 120, seed: 0x2001 },
  )
})

test("PBT [10cc822e, 69bb4d7c/HC-239]: enforceConversationBudget 严格守住 800KB 上限并保留草稿与最新消息后缀", () => {
  fc.assert(
    fc.record({
      msgCount: fc.integer(1, 220),
      msgSize: fc.integer(200, 12_000),
      draftText: fc.unicodeString({ minLength: 0, maxLength: 30 }),
    }),
    ({ msgCount, msgSize, draftText }) => {
      const messages = Array.from({ length: msgCount }, (_, i) => ({
        sequence: i + 1,
        type: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        occurredAtMs: 1_700_000_000_000 + i,
        payload: JSON.stringify({ text: `m${i}:` + "x".repeat(msgSize) }),
      }))
      const input = {
        scroll: { anchorEntryId: null, offsetPx: 0, following: true, seenContentRevision: null },
        expandedTools: [],
        expandedOutputs: [],
        draft: { text: draftText, selectionStart: 0, selectionEnd: 0, revision: 3, referenceIds: [], attachmentIds: [] },
        localDirectoryPath: "/ws/demo",
        syncCache: { syncedSequence: msgCount, syncedAtMs: 1_700_000_100_000, messages },
      }
      const out = enforceConversationBudget(input)
      assert.equal(out.draft.text, draftText)
      assert.equal(out.localDirectoryPath, "/ws/demo")
      assert.ok(Buffer.byteLength(JSON.stringify(out), "utf8") <= 800_000 || out.syncCache!.messages.length === 0)
      const kept = out.syncCache!.messages
      if (kept.length > 0) {
        assert.equal(kept.at(-1)!.sequence, msgCount)
        for (let i = 1; i < kept.length; i++) {
          assert.equal(kept[i]!.sequence, kept[i - 1]!.sequence + 1)
        }
      }
    },
    { numRuns: 120, seed: 0x2002 },
  )
})

test("PBT [HC-226, HC-224]: validRelativePath 与 contains 严格阻断穿越、空字节、反斜杠、.git 变体与兄弟前缀绕过", () => {
  fc.assert(
    fc.record({
      seg: fc.constantFrom("..", ".", ".git", ".GIT", ".Git", "a\\b", "a\0b", ""),
      prefix: fc.constantFrom("", "src/", "a/b/"),
      suffix: fc.constantFrom("", "/file.ts"),
      rootBad: fc.constantFrom("/etc/passwd", "C:foo", "\\\\server\\share"),
    }),
    ({ seg, prefix, suffix, rootBad }) => {
      const bad = `${prefix}${seg}${suffix}`
      assert.equal(validRelativePath(bad), false, `危险相对路径必须被拒绝: ${JSON.stringify(bad)}`)
      assert.equal(validRelativePath(rootBad), false, `绝对/盘符前缀必须被拒绝: ${JSON.stringify(rootBad)}`)
    },
    { numRuns: 150, seed: 0x2003 },
  )

  fc.assert(
    fc.record({
      rootName: fc.string({ minLength: 1, maxLength: 8, alphabet: "abcde" }),
      siblingSuffix: fc.string({ minLength: 1, maxLength: 5, alphabet: "xyz123" }),
      child: fc.string({ minLength: 1, maxLength: 8, alphabet: "abcde" }),
    }),
    ({ rootName, siblingSuffix, child }) => {
      const root = `/tmp/${rootName}`
      const sibling = `/tmp/${rootName}${siblingSuffix}/secret.txt`
      const inside = `/tmp/${rootName}/${child}/ok.ts`
      assert.equal(contains(root, sibling), false, `兄弟前缀目录不可误判为 root 内部: ${root} vs ${sibling}`)
      assert.equal(contains(root, inside), true)
    },
    { numRuns: 150, seed: 0x2004 },
  )
})

test("PBT: compareProjectEntries 满足严格弱序（非自反、反对称与传递性）", () => {
  const entryArb = fc.record({
    kind: fc.constantFrom("directory" as const, "file" as const, "symlink" as const),
    name: fc.oneOf(
      fc.constantFrom("a", "b", "file1", "file2", "file10", "模块1", "模块2", "模块10"),
      fc.unicodeString({ minLength: 1, maxLength: 8 }),
    ),
    dir: fc.constantFrom("src", "docs", "test"),
  })

  fc.assert(
    fc.record({ a: entryArb, b: entryArb, c: entryArb }),
    ({ a, b, c }) => {
      const mk = (x: typeof a, suffix: string) => ({
        path: `${x.dir}/${x.name}-${suffix}`,
        name: x.name,
        kind: x.kind,
        expandable: x.kind === "directory",
      })
      const ea = mk(a, "1"), eb = mk(b, "2"), ec = mk(c, "3")
      assert.equal(compareProjectEntries(ea, ea), 0)
      const ab = Math.sign(compareProjectEntries(ea, eb))
      const ba = Math.sign(compareProjectEntries(eb, ea))
      assert.equal(ab, -ba)
      const bc = Math.sign(compareProjectEntries(eb, ec))
      const ac = Math.sign(compareProjectEntries(ea, ec))
      if (ab > 0 && bc > 0) assert.equal(ac > 0, true)
      if (ab < 0 && bc < 0) assert.equal(ac < 0, true)
    },
    { numRuns: 200, seed: 0x2005 },
  )
})

test("PBT/并发 [INV-3]: PersonalStore.conversationPromptQueue 并发写入线性化且 flush() 覆盖等待", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pbt-inv3-"))
  try {
    const convStore = new LocalConversationStore(dir, "https://local.test")
    const created = await convStore.create(ACCOUNT_ID, { conversationId: CONV_ID, workspaceId: null, title: "q" })
    assert.equal(created.ok, true)
    const identity: LocalIdentityProvider = {
      personalIdentity: () => ({ generation: 1, accountId: ACCOUNT_ID, workspaces: [WORKSPACE_ID] }),
    }
    const store = new PersonalStore(identity, "https://local.test", dir, convStore)
    const scope = { accountId: ACCOUNT_ID, workspaceId: null, projectId: null, conversationId: CONV_ID }

    // 并发触发 5 次待发队列更新，验证无 Lost Update 且最终磁盘状态与串行序一致
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map(i =>
        store.conversationPromptQueue(scope, {
          items: [{
            requestId: `00000000-0000-4000-8000-00000000000${i}`,
            text: `msg-${i}`,
            referenceIds: [],
            attachments: [],
          }],
        }),
      ),
    )
    assert.ok(results.every(r => r.ok))
    assert.equal(await store.flush(), true)
    const finalRead = await store.conversationPromptQueue(scope)
    assert.equal(finalRead.ok, true)
    assert.equal(finalRead.value.items.length, 1)
    assert.match(finalRead.value.items[0]!.text, /^msg-[1-5]$/)
    // 关键线性化不变量：5 次并发写入必须产生 5 个递增修订号（0 个 Lost Update）
    const { readdirSync } = await import("node:fs")
    const pdir = join(dir, "personal-view-v2")
    const pqFile = readdirSync(pdir).find(f => f.startsWith("prompt-queue-"))!
    const persisted = JSON.parse(await readFile(join(pdir, pqFile), "utf8")) as { revision: number; data: { items: { text: string }[] } }
    assert.equal(persisted.revision, 5)
    assert.equal(persisted.data.items[0]!.text, finalRead.value.items[0]!.text)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("回归 [F-02]: enforceConversationBudget 在 22 字节边界内不得误删消息，enforceDetailBudget 守住 historyTrimmed:false 边界", () => {
  // 1) 构造落入 (SAFE_CACHE_BYTES - 22, SAFE_CACHE_BYTES] 区间且无 cacheTruncated 的记录
  const conv = {
    scroll: { anchorEntryId: null, offsetPx: 0, following: true, seenContentRevision: null },
    expandedTools: [],
    expandedOutputs: [],
    draft: { text: "", selectionStart: 0, selectionEnd: 0, revision: 1, referenceIds: [], attachmentIds: [] },
    localDirectoryPath: null,
    syncCache: {
      syncedSequence: 2,
      syncedAtMs: 1_700_000_000_000,
      messages: [
        { sequence: 1, type: "user" as const, occurredAtMs: 1_700_000_000_001, payload: "a" },
        { sequence: 2, type: "assistant" as const, occurredAtMs: 1_700_000_000_002, payload: "" },
      ],
    },
  }
  const baseBytes = Buffer.byteLength(JSON.stringify(conv), "utf8")
  conv.syncCache.messages[1]!.payload = "x".repeat(799_990 - baseBytes)
  assert.equal(Buffer.byteLength(JSON.stringify(conv), "utf8"), 799_990)
  const convOut = enforceConversationBudget(conv)
  assert.equal(convOut.syncCache!.messages.length, 2)
  assert.notEqual(convOut.syncCache!.cacheTruncated, true)

  // 2) 构造显式带 historyTrimmed:false 且仅超出 4 MiB 上限 10 字节的 DetailFile
  const detail = {
    version: 1 as const,
    conversationId: CONV_ID,
    nextSequence: 3,
    historyTrimmed: false,
    turns: [
      {
        turnId: "t-1",
        sequenceStart: 1,
        sequenceEnd: 2,
        userText: "hi",
        reply: "",
        status: "completed" as const,
        acceptedAtMs: 1_700_000_000_000,
        completedAtMs: 1_700_000_000_100,
      },
    ],
  }
  const overhead = Buffer.byteLength(JSON.stringify(detail), "utf8")
  detail.turns[0]!.reply = "r".repeat(MAX_CONVERSATION_DETAIL_BYTES + 10 - overhead)
  assert.equal(Buffer.byteLength(JSON.stringify(detail), "utf8"), MAX_CONVERSATION_DETAIL_BYTES + 10)
  const detailOut = enforceDetailBudget(detail)
  assert.ok(Buffer.byteLength(JSON.stringify(detailOut), "utf8") <= MAX_CONVERSATION_DETAIL_BYTES)
  assert.equal(detailOut.historyTrimmed, true)
})

test("回归 [TS-01]: PersonalStore.save 仅修改 scroll/draft 时不触发 onConversationCacheChanged 索引重建", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pbt-ts01-cache-"))
  try {
    const convStore = new LocalConversationStore(dir, "https://local.test")
    const created = await convStore.create(ACCOUNT_ID, { conversationId: CONV_ID, workspaceId: null, title: "cache" })
    assert.equal(created.ok, true)
    const identity: LocalIdentityProvider = {
      personalIdentity: () => ({ generation: 1, accountId: ACCOUNT_ID, workspaces: [WORKSPACE_ID] }),
    }
    const store = new PersonalStore(identity, "https://local.test", dir, convStore)
    const key = { kind: "conversation" as const, workspaceId: null, projectId: null, conversationId: CONV_ID }
    const loaded = await store.load(key)
    assert.equal(loaded.ok, true)

    let cacheEvents = 0
    store.onConversationCacheChanged(() => { cacheEvents += 1 })

    const baseSyncCache = {
      syncedSequence: 1,
      syncedAtMs: 1_700_000_000_000,
      messages: [{ sequence: 1, type: "user" as const, occurredAtMs: 1_700_000_000_001, payload: "{\"text\":\"hello\"}" }],
    }
    const baseRecord = {
      scroll: { anchorEntryId: null, offsetPx: 0, following: true, seenContentRevision: 1 },
      expandedTools: [],
      expandedOutputs: [],
      draft: { text: "a", selectionStart: 1, selectionEnd: 1, revision: 1, referenceIds: [], attachmentIds: [] },
      localDirectoryPath: null,
      syncCache: baseSyncCache,
    }
    // 首次写入 syncCache：必须通知 1 次
    assert.equal((await store.save(key, 1, baseRecord)).ok, true)
    assert.equal(cacheEvents, 1)

    // 后续仅修改 scroll 与 draft（syncCache 完全未变）：通知次数必须仍为 1（0 次无效 FTS 重建）
    for (let i = 2; i <= 10; i += 1) {
      const saved = await store.save(key, i, {
        ...baseRecord,
        scroll: { anchorEntryId: `e-${i}`, offsetPx: i, following: true, seenContentRevision: i },
        draft: { ...baseRecord.draft, text: `draft-${i}`, revision: i },
      })
      assert.equal(saved.ok, true)
    }
    assert.equal(cacheEvents, 1)

    // 当 syncCache 实际新增一条消息时：必须再次通知
    const updatedSync = await store.save(key, 11, {
      ...baseRecord,
      syncCache: {
        syncedSequence: 2,
        syncedAtMs: 1_700_000_000_500,
        messages: [
          ...baseSyncCache.messages,
          { sequence: 2, type: "assistant" as const, occurredAtMs: 1_700_000_000_500, payload: "{\"text\":\"world\"}" },
        ],
      },
    })
    assert.equal(updatedSync.ok, true)
    assert.equal(cacheEvents, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
