/** HC-245 C：实际回环MCP正文交付、固定资源/权限，纯Skill换版不重配或换token。 */
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { randomUUID } from "node:crypto"
import {
  assetSha256,
  canonicalAssetJson,
  scanTeamAsset,
  type CollaborationState,
} from "@workbench/collaboration-client"
import type * as A from "@workbench/collaboration-client/types"
import type { LocalAcpSession, LocalAcpSessionSetup } from "@workbench/acp-runtime"
import { TeamAssetsService } from "../src/main/team-assets/service.js"
import { WorkbenchContextService } from "../src/main/workbench-context/service.js"
import { ProjectMemoryStore } from "../src/main/workbench-context/memory-store.js"
const fixtures = JSON.parse(
  await readFile(
    new URL("../../contracts/fixtures/team-assets-scan.json", import.meta.url),
    "utf8",
  ),
)
const ok = <T>(r: A.CollaborationResult<T>): T => {
  assert.ok(r.ok, JSON.stringify(r))
  if (!r.ok) throw new Error()
  return r.value
}
test("正文与资源经正式token实际交付，纯Skill更新保持token/原生会话，非Git不接受自报仓库", async () => {
  const root = await mkdtemp(join(tmpdir(), "hc245-context-")),
    workspace = randomUUID(),
    account = "a".repeat(32),
    asset = randomUUID(),
    versions = new Map<string, A.TeamAssetVersion>()
  let current!: A.TeamAssetVersion,
    withdrawn = false,
    resolves = 0,
    matched: string[][] = []
  const login = { accountId: account, generation: 1, workspaces: [workspace], offline: false }
  const client = {
    readTeamAssetVersion: async (_w: string, _a: string, v: string) => ({
      ok: true,
      value: versions.get(v),
    }),
    resolveTeamAssets: async (_w: string, r: A.TeamAssetResolveRequest) => {
      resolves++
      matched.push(r.repositoryIds)
      return {
        ok: true,
        value: {
          ruleSetVersion: "1",
          items: r.selections.map((s) => ({
            ...s,
            status: withdrawn
              ? "withdrawn"
              : versions.get(s.versionId)!.candidate.scope.kind === "repositories" &&
                  !r.repositoryIds.length
                ? "not_applicable"
                : "ready",
            currentVersionId: current.versionId,
          })),
        },
      }
    },
    listRepositories: async () => ({ ok: true, value: { repositories: [] } }),
    listKnowledge: async () => ({ ok: true, value: { items: [], nextAfterId: null } }),
  }
  const identity = {
    personalIdentity: () => login,
    refreshIdentity: async () => ({ ok: true, value: {} }),
    onStateChanged: () => () => {},
    applicationWorkspace: async (_w: string, fn: (c: unknown) => unknown) => fn(client),
  } as unknown as CollaborationState
  const assets = new TeamAssetsService({
    identity,
    userData: root,
    origin: "http://127.0.0.1:49001",
    chooseDirectory: async () => null,
    chooseFile: async () => null,
    confirmProgram: async () => true,
    secure: {
      isAvailable: () => false,
      encrypt: () => {
        throw new Error()
      },
      decrypt: () => {
        throw new Error()
      },
    },
  })
  const scope = {
      accountId: account,
      workspaceId: workspace,
      projectId: null,
      conversationId: randomUUID(),
    },
    bindingId = randomUUID()
  const context = new WorkbenchContextService({
    identity,
    origin: "http://127.0.0.1:49001",
    assets,
    store: new ProjectMemoryStore(join(root, "memory")),
    authorizeBinding: async () => true,
  })
  let setup: LocalAcpSessionSetup = {},
    reconfigures = 0,
    sessionId = "stable-native"
  const runtime = {
    getSessionSetup: () => structuredClone(setup),
    connect: async () => ({}),
    getState: () => ({ sessionId, agentCapabilities: { mcpCapabilities: { http: true } } }),
    getAvailability: () => ({ available: true }),
    reconfigureSession: async (next: LocalAcpSessionSetup) => {
      reconfigures++
      setup = next
      sessionId = "changed"
      context.resetDeliveredContext(scope)
      return {}
    },
  } as unknown as LocalAcpSession
  const make = (n: number, repo = false) => {
    const c = structuredClone(fixtures[0].candidate) as A.TeamAssetCandidate
    c.scope = repo
      ? { kind: "repositories", repositoryIds: [randomUUID()] }
      : { kind: "workspace", repositoryIds: [] }
    c.skill!.files.push({
      path: "references/guide.txt",
      text: "RESOURCE_" + n,
      sha256: assetSha256("RESOURCE_" + n),
    })
    c.skill!.sha256 = assetSha256(canonicalAssetJson(c.skill!.files))
    const scan = scanTeamAsset(c)
    assert.equal(scan.verdict, "pass")
    const v = {
      assetId: asset,
      versionId: randomUUID(),
      number: n,
      candidate: c,
      contentDigest: scan.contentDigest,
      scanReport: scan,
      proposerId: account,
      reviewerId: account,
      publishedAtMs: 1,
      proposalId: randomUUID(),
    }
    versions.set(v.versionId, v)
    current = v
    return v
  }
  try {
    setup = await context.prepareSession(scope, bindingId)
    const base = JSON.stringify(setup)
    await context.activateForTurn({
      scope,
      bindingId,
      directoryPath: root,
      turnId: "no-subscriptions",
      runtime,
    })
    assert.equal(resolves, 0)
    const v1 = make(1)
    ok(await assets.localAction(workspace, asset, v1.versionId, "enable"))
    await context.activateForTurn({ scope, bindingId, directoryPath: root, turnId: "t1", runtime })
    const first = await context.assembleTurnContext({
      scope,
      directoryPath: root,
      userText: "read",
      turnId: "t1",
    })
    assert.match(JSON.stringify(first.contextBlocks), /团队技能目录/)
    context.confirmTurnDelivered(scope, "t1")
    const server = setup.mcpServers![0]
    assert.ok("url" in server)
    const token = server.headers[0].value
    let callId = 0
    async function call(name: string, args: unknown = {}) {
      const r = await fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: token },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++callId,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      })
      assert.equal(r.status, 200)
      return (await r.json()).result
    }
    const list = await call("list_team_skills"),
      ref = list.structuredContent.items[0].referenceId
    assert.ok(
      (await call("read_team_skill", { referenceId: ref })).structuredContent.text.includes(
        "阅读变更",
      ),
    )
    assert.equal(
      (await call("read_team_skill", { referenceId: ref, path: "references/guide.txt" }))
        .structuredContent.text,
      "RESOURCE_1",
    )
    assert.equal(context.teamAssetState(scope)[0].stage, "body_delivered")
    assert.equal(
      (await call("read_team_skill", { referenceId: ref, path: "../outside" })).isError,
      true,
    )
    await context.onTurnSettled({ scope, turnId: "t1", outcome: "completed" })
    const v2 = make(2)
    ok(await assets.localAction(workspace, asset, v2.versionId, "enable"))
    await context.activateForTurn({ scope, bindingId, directoryPath: root, turnId: "t2", runtime })
    const second = await context.assembleTurnContext({
      scope,
      directoryPath: root,
      userText: "next",
      turnId: "t2",
    })
    assert.match(JSON.stringify(second.contextBlocks), new RegExp(v2.versionId))
    assert.ok(!JSON.stringify(second.contextBlocks).includes("<本机记忆"))
    assert.equal(reconfigures, 0)
    assert.equal(sessionId, "stable-native")
    assert.equal(JSON.stringify(setup), base)
    withdrawn = true
    assert.equal(
      (await call("read_team_skill", { referenceId: `skill:${asset}:${v2.versionId}` })).isError,
      true,
    )
    withdrawn = false
    await context.onTurnSettled({ scope, turnId: "t2", outcome: "completed" })
    const scoped = make(3, true)
    ok(await assets.localAction(workspace, asset, scoped.versionId, "enable"))
    await context.activateForTurn({ scope, bindingId, directoryPath: root, turnId: "t3", runtime })
    assert.ok(matched.at(-1)!.length === 0)
    assert.ok(context.teamAssetState(scope).every((s) => s.stage === "unavailable"))
    assert.equal(reconfigures, 0)
    const draft = await context.prepareKnowledgeDraft(scope, "draft", root, [])
    const ds = draft.setup.mcpServers[0]
    const response = await fetch(ds.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: ds.headers[0].value },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })
    assert.ok(!(await response.text()).includes("read_team_skill"))
    draft.close()
  } finally {
    await context.dispose()
    assets.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test("模板合并保留宿主项，同名/32总数拒绝；零订阅仍移除上轮MCP", async () => {
  const root = await mkdtemp(join(tmpdir(), "hc245-merge-")),
    workspace = randomUUID(),
    account = "b".repeat(32),
    asset = randomUUID(),
    version = randomUUID(),
    scope = {
      accountId: account,
      workspaceId: workspace,
      projectId: null,
      conversationId: randomUUID(),
    },
    bindingId = randomUUID()
  const identity = {
    personalIdentity: () => ({
      accountId: account,
      generation: 1,
      workspaces: [workspace],
      offline: false,
    }),
    refreshIdentity: async () => ({ ok: true, value: {} }),
    onStateChanged: () => () => {},
  } as unknown as CollaborationState
  let selected = true,
    http = true,
    changes = 0,
    servers: NonNullable<LocalAcpSessionSetup["mcpServers"]> = [],
    states: import("../src/shared/team-assets-host.js").TeamAssetUseState[] = []
  const assets = {
    activate: async () => ({
      selected,
      skills: [],
      servers,
      states: structuredClone(states),
      repositoryIds: [],
    }),
  } as unknown as TeamAssetsService
  const context = new WorkbenchContextService({
    identity,
    origin: "http://127.0.0.1:49002",
    assets,
    store: new ProjectMemoryStore(join(root, "memory")),
    authorizeBinding: async () => true,
  })
  let setup: LocalAcpSessionSetup = {}
  const runtime = {
    getSessionSetup: () => structuredClone(setup),
    connect: async () => ({}),
    getState: () => ({ agentCapabilities: { mcpCapabilities: { http } } }),
    getAvailability: () => ({ available: true }),
    reconfigureSession: async (next: LocalAcpSessionSetup) => {
      setup = structuredClone(next)
      changes++
      context.resetDeliveredContext(scope)
      return {}
    },
  } as unknown as LocalAcpSession
  const native = {
      name: "personal-tools",
      type: "http" as const,
      url: "https://personal.invalid/mcp",
      headers: [],
    },
    team = {
      name: "team-" + asset,
      type: "http" as const,
      url: "https://team.invalid/mcp",
      headers: [],
    }
  const activate = (turnId: string) =>
    context.activateForTurn({ scope, bindingId, directoryPath: root, turnId, runtime })
  try {
    setup = await context.prepareSession(scope, bindingId, { mcpServers: [native] })
    const base = JSON.stringify(setup)
    servers = [team]
    states = [
      {
        assetId: asset,
        versionId: version,
        title: "团队工具",
        kind: "mcp",
        stage: "configuration_delivered",
        message: "准备",
      },
    ]
    await activate("one")
    assert.equal(changes, 1)
    assert.deepEqual(setup.mcpServers![0], native)
    assert.equal(context.teamAssetState(scope)[0].stage, "configuration_delivered")
    await activate("same")
    assert.equal(changes, 1)
    selected = false
    servers = []
    states = []
    await activate("last-off")
    assert.equal(changes, 2)
    assert.equal(JSON.stringify(setup), base)
    setup = await context.prepareSession(scope, bindingId, { mcpServers: [team] })
    selected = true
    servers = [team]
    states = [
      {
        assetId: asset,
        versionId: version,
        title: "团队工具",
        kind: "mcp",
        stage: "configuration_delivered",
        message: "准备",
      },
    ]
    await activate("collision")
    assert.match(context.teamAssetState(scope)[0].message, /同名/)
    assert.equal(changes, 2)
    const original = Array.from({ length: 31 }, (_, i) => ({ ...native, name: "personal-" + i }))
    setup = await context.prepareSession(scope, bindingId, { mcpServers: original })
    await activate("limit")
    assert.match(context.teamAssetState(scope)[0].message, /32/)
    assert.equal(changes, 2)
    assert.equal(setup.mcpServers!.length, 32)
    setup = await context.prepareSession(scope, bindingId)
    http = false
    await activate("unsupported")
    assert.equal(context.teamAssetState(scope)[0].stage, "unavailable")
    assert.match(context.teamAssetState(scope)[0].message, /不支持/)
  } finally {
    await context.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
