/** 目录真实异步状态回归：切视图/身份、成功写入后的重读、旧分页/失败乱序；不启动桌面或服务。 */
import assert from "node:assert/strict"
import { test } from "node:test"
import type * as A from "@workbench/collaboration-client/types"
import type { TeamAssetsHost } from "../src/shared/team-assets-host.ts"
import {
  AssetDirectory,
  assetDirectoryKey,
  type AssetDirectoryQuery,
} from "../src/renderer/features/team-assets/asset-directory.ts"
import { collectSessionDiagnostics } from "@workbench/workbench-ui/acp"
import { teamAssetDiagnostics } from "../src/renderer/features/session/cloud-sync-merge.js"

const ok = <T>(value: T): A.CollaborationResult<T> => ({ ok: true, value })
const deferred = <T>() => {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
const query = (patch: Partial<AssetDirectoryQuery> = {}): AssetDirectoryQuery => ({
  accountId: "author",
  workspaceId: "team",
  view: "published",
  q: "",
  kind: "",
  repository: "",
  revision: 0,
  ...patch,
})
const asset = (id: string, state: "published" | "withdrawn" = "published"): A.TeamAsset => ({
  assetId: id,
  workspaceId: "team",
  kind: "mcp",
  key: id,
  title: id,
  currentVersionId: "v1",
  revision: 1,
  state,
  updatedAtMs: 1,
  withdrawnBy: null,
  withdrawReason: null,
})
const proposal = (
  id: string,
  status: A.TeamAssetProposalSummary["status"] = "submitted",
): A.TeamAssetProposalSummary => ({
  proposalId: id,
  workspaceId: "team",
  proposerId: "author",
  revision: 1,
  status,
  updatedAtMs: 1,
  submittedAtMs: 1,
  proposerActive: true,
  title: id,
  kind: "mcp",
})
const fixture = (patch: Partial<TeamAssetsHost> = {}, role: "admin" | "developer" = "admin") => {
  const host = {
    list: async () => ok({ items: [], nextAfterId: null }),
    proposals: async () => ok({ items: [], nextAfterId: null }),
    localStatus: async () => ok([]),
    ...patch,
  } as TeamAssetsHost
  const collaboration = { getWorkspaceAccess: async () => ok({ role }) } as Pick<
    A.CollaborationHost,
    "getWorkspaceAccess"
  >
  return new AssetDirectory(host, collaboration)
}
const nextTask = () => new Promise<void>((resolve) => setImmediate(resolve))

test("写入确认后失效旧首屏：我的提议自动读取新结果；审核和下架后的刷新替换原行", async () => {
  const old = deferred<A.CollaborationResult<A.TeamAssetProposalListResponse>>()
  let reads = 0,
    status: A.TeamAssetProposalSummary["status"] = "submitted",
    state: A.TeamAsset["state"] = "published"
  const directory = fixture({
    proposals: async (_w, view, _status, after) => {
      assert.equal(view, "mine")
      assert.equal(after, null)
      reads++
      return reads === 1 ? old.promise : ok({ items: [proposal("new", status)], nextAfterId: null })
    },
    list: async () => ok({ items: [asset("published", state)], nextAfterId: null }),
  })
  const mine = query({ view: "mine" })
  const pending = directory.load(mine)
  await nextTask()
  directory.invalidate() // 页面仅在已收到保存/提交成功回执后触发。
  assert.equal(directory.getSnapshot().loading, true)
  assert.equal(directory.getSnapshot().after, null)
  await directory.load({ ...mine, revision: 1 })
  old.resolve(ok({ items: [], nextAfterId: "stale-cursor" }))
  await pending
  assert.deepEqual(
    directory.getSnapshot().proposals.map((p) => p.proposalId),
    ["new"],
  )
  assert.equal(directory.getSnapshot().after, null)
  assert.equal(directory.getSnapshot().loading, false)
  status = "published"
  directory.invalidate()
  await directory.load({ ...mine, revision: 2 })
  assert.equal(directory.getSnapshot().proposals[0].status, "published")
  await directory.load(query())
  state = "withdrawn"
  directory.invalidate()
  await directory.load(query({ revision: 1 }))
  assert.equal(directory.getSnapshot().assets[0].state, "withdrawn")
  assert.deepEqual(directory.getSnapshot().proposals, [])
})

test("待审不复用我的提议或游标，旧分页失败不清新查询的加载态或结果", async () => {
  const more = deferred<A.CollaborationResult<A.TeamAssetProposalListResponse>>()
  const review = deferred<A.CollaborationResult<A.TeamAssetProposalListResponse>>()
  const calls: Array<[string, string | null]> = []
  const directory = fixture({
    proposals: async (_w, view, _status, after) => {
      calls.push([view, after])
      if (view === "review") return review.promise
      return after ? more.promise : ok({ items: [proposal("mine")], nextAfterId: "mine-next" })
    },
  })
  const mine = query({ view: "mine" }),
    pendingQuery = query({ view: "review" })
  await directory.load(mine)
  const oldMore = directory.load(mine, true)
  await nextTask()
  const pending = directory.load(pendingQuery)
  assert.equal(directory.getSnapshot().loading, true)
  assert.equal(directory.getSnapshot().key, assetDirectoryKey(pendingQuery))
  assert.deepEqual(directory.getSnapshot().proposals, [])
  assert.equal(directory.getSnapshot().after, null)
  more.reject(new Error("旧分页出错"))
  await oldMore
  assert.equal(directory.getSnapshot().loading, true)
  assert.equal(directory.getSnapshot().error, "")
  review.resolve(ok({ items: [proposal("review")], nextAfterId: "review-next" }))
  await pending
  await directory.load(mine, true) // 旧按钮即使晚到，也不能借新查询的cursor。
  assert.deepEqual(
    directory.getSnapshot().proposals.map((p) => p.proposalId),
    ["review"],
  )
  assert.deepEqual(calls, [
    ["mine", null],
    ["mine", "mine-next"],
    ["review", null],
  ])
})

test("切账号/团队/筛选时旧回包无效；当前失败是真实错误，非管理员不能读取待审", async () => {
  const old = deferred<A.CollaborationResult<A.TeamAssetListResponse>>()
  const calls: Array<[string, A.TeamAssetQuery]> = []
  const directory = fixture({
    list: async (w, q) => {
      calls.push([w, q])
      return calls.length === 1 ? old.promise : ok({ items: [asset("current")], nextAfterId: null })
    },
  })
  const pending = directory.load(query())
  await nextTask()
  const current = query({
    accountId: "other",
    workspaceId: "other-team",
    q: "new",
    kind: "mcp",
    repository: "repo",
  })
  await directory.load(current)
  old.resolve(ok({ items: [asset("old-account")], nextAfterId: "old-next" }))
  await pending
  assert.equal(directory.getSnapshot().key, assetDirectoryKey(current))
  assert.deepEqual(
    directory.getSnapshot().assets.map((a) => a.assetId),
    ["current"],
  )
  assert.equal(calls[1][0], "other-team")
  assert.deepEqual(calls[1][1], {
    q: "new",
    kind: "mcp",
    scopeMode: "applicable",
    repositoryIds: ["repo"],
  })

  const broken = fixture({
    list: async () => {
      throw new Error("暂不可读取")
    },
  })
  await broken.load(query())
  assert.equal(broken.getSnapshot().error, "暂不可读取")
  assert.equal(broken.getSnapshot().loading, false)
  const member = fixture(
    {
      proposals: async () => {
        assert.fail("不可调用管理员目录")
      },
    },
    "developer",
  )
  await member.load(query({ view: "review" }))
  assert.equal(member.getSnapshot().redirect, "mine")
  assert.equal(member.getSnapshot().admin, false)
})

test("会话正常资产交付不额外报警，真实不可用与原配置诊断保留，不改工具事实", () => {
  const common = { assetId: "a", versionId: "v", title: "团队工具", kind: "mcp" as const }
  const normal = [
    {
      ...common,
      kind: "skill" as const,
      stage: "directory_delivered" as const,
      message: "本轮技能目录已提供，正文尚未读取。",
    },
    {
      ...common,
      kind: "skill" as const,
      stage: "body_delivered" as const,
      message: "正文已交付。",
    },
    {
      ...common,
      stage: "configuration_delivered" as const,
      message: "配置已交给Agent，连接待确认。",
    },
  ]
  assert.equal(collectSessionDiagnostics(null, teamAssetDiagnostics({ teamAssets: normal })), "")
  assert.equal(collectSessionDiagnostics(null, teamAssetDiagnostics(null)), "")
  for (const message of [
    "缺少本机凭据。",
    "会话配置更新未成功，本轮尚未发送。",
    "团队资格暂不可确认。",
    "已下架，本轮停止使用。",
  ]) {
    const state = {
      setupDiagnostics: ["保留宿主诊断"],
      teamAssets: [...normal, { ...common, stage: "unavailable" as const, message }],
    }
    const before = structuredClone(state)
    assert.equal(collectSessionDiagnostics(state, teamAssetDiagnostics(state)), `保留宿主诊断 团队工具：${message}`)
    assert.deepEqual(state, before)
  }
})

test("列表先返回时本机状态仍未知，失败不冒充未启用；成功的空列表才代表没有本机选择", async () => {
  const local = deferred<A.CollaborationResult<[]>>()
  const directory = fixture({
    list: async () => ok({ items: [asset("mcp")], nextAfterId: null }),
    localStatus: async () => local.promise,
  })
  const pending = directory.load(query())
  await nextTask()
  assert.equal(directory.getSnapshot().assets.length, 1)
  assert.equal(directory.getSnapshot().loading, false)
  assert.equal(directory.getSnapshot().locals, null)
  local.reject(new Error("本机状态读取失败"))
  await pending
  assert.equal(directory.getSnapshot().locals, null)
  assert.equal(directory.getSnapshot().error, "本机状态读取失败")
  const ready = fixture()
  await ready.load(query())
  assert.deepEqual(ready.getSnapshot().locals, [])
})
