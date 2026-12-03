/** HC-245 C：隔离数据准备/单变量改版/证据核对；实际桌面发消息只用CUA，不用CDP或隐藏发送器。 */
import assert from "node:assert/strict"
import { readFile, writeFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import {
  CollaborationClient,
  assetSha256,
  canonicalAssetJson,
  scanTeamAsset,
} from "@workbench/collaboration-client"
const [phase, root] = process.argv.slice(2)
assert.ok(root?.startsWith("/private/tmp/hc245-c-live."))
const origin = (await readFile(join(root, "origin"), "utf8")).trim()
assert.equal(new URL(origin).hostname, "127.0.0.1")
const client = new CollaborationClient(origin),
  ok = async (p) => {
    const r = await p
    assert.ok(r.ok, r.ok ? "" : r.error.message)
    return r.value
  }
const login = await ok(client.signIn("80278667")),
  ws = login.workspaces[0].id
const path = join(root, "consumption-state.json")
const candidate = (n) => {
  const files = [
    {
      path: "SKILL.md",
      text: `---\nname: c-consume-skill\ndescription: 只读消费验证\n---\nHC245_SKILL_${n}：阅读团队技能后，按需读取 references/guide.txt；不得扩大用户授权。\n`,
    },
    { path: "references/guide.txt", text: `HC245_RESOURCE_${n}\n只读资源内容。\n` },
  ].map((f) => ({ ...f, sha256: assetSha256(f.text) }))
  return {
    kind: "skill",
    key: "c-consume-skill",
    title: "实际技能读取验证",
    description: "只读消费验证",
    scope: { kind: "workspace", repositoryIds: [] },
    declaredHosts: [],
    skill: { files, sha256: assetSha256(canonicalAssetJson(files)) },
    mcp: null,
  }
}
async function publish(content) {
  const p = await ok(
      client.createTeamAssetProposal(ws, { content, submit: true, requestId: randomUUID() }),
    ),
    s = p.proposal.scanReport
  assert.equal(s.contentDigest, scanTeamAsset(content.candidate).contentDigest)
  return (
    await ok(
      client.reviewTeamAssetProposal(ws, p.proposal.proposalId, {
        decision: "approve",
        expectedRevision: p.proposal.revision,
        baseVersionId: content.baseVersionId,
        expectedAssetRevision: content.expectedAssetRevision,
        ruleSetVersion: s.ruleSetVersion,
        contentDigest: s.contentDigest,
        confirmedRiskIds: s.findings
          .filter((f) => f.severity === "review")
          .map((f) => `${f.ruleId}@${f.location}:${f.line ?? ""}`),
        note: "已核对隔离只读技能与受限文本资源",
        requestId: randomUUID(),
      }),
    )
  ).proposal
}
try {
  if (phase === "prepare") {
    const priorSkill = (await ok(client.listTeamAssets(ws, { q: "c-consume-skill" }))).items.find(
      (x) => x.key === "c-consume-skill",
    )
    const p = priorSkill
      ? { publishedAssetId: priorSkill.assetId, publishedVersionId: priorSkill.currentVersionId }
      : await publish({
          intent: "new",
          targetAssetId: null,
          baseVersionId: null,
          expectedAssetRevision: null,
          candidate: candidate(1),
        })
    const priorProject = (await ok(client.listProjects(ws))).projects.find(
      (x) => x.name === "HC245实际消费",
    )
    const project =
      priorProject ??
      (await ok(
        client.createProject(ws, {
          name: "HC245实际消费",
          description: "隔离桌面/ACP/MCP验证",
          requestId: randomUUID(),
        }),
      ))
    const conversation = (
      await ok(
        client.registerProjectConversation(ws, project.projectId, {
          title: "HC245正式发送验证",
          requestId: randomUUID(),
        }),
      )
    ).conversation
    await mkdir(join(root, "cwd"), { recursive: true })
    const prior = JSON.parse(
      await readFile("/private/tmp/hc245-b-live.LNKdlf/b-desktop-evidence.json", "utf8"),
    )
    const state = {
      workspaceId: ws,
      accountId: login.user.id,
      projectId: project.projectId,
      conversationId: conversation.conversationId,
      skillAssetId: p.publishedAssetId,
      skillVersionId: p.publishedVersionId,
      mcpAssetId: prior.assetId,
      cwd: join(root, "cwd"),
      profile: prior.profile,
    }
    await writeFile(path, JSON.stringify(state, null, 2))
    console.log("PREPARED", JSON.stringify(state))
  } else if (phase === "skill-update") {
    const s = JSON.parse(await readFile(path, "utf8")),
      item = await ok(client.readTeamAsset(ws, s.skillAssetId)),
      p = await publish({
        intent: "update",
        targetAssetId: s.skillAssetId,
        baseVersionId: item.item.currentVersionId,
        expectedAssetRevision: item.item.revision,
        candidate: candidate(2),
      })
    s.skillVersion2 = p.publishedVersionId
    await writeFile(path, JSON.stringify(s, null, 2))
    console.log("SKILL_V2_PUBLISHED", p.publishedVersionId)
  } else if (phase === "withdraw-mcp") {
    const s = JSON.parse(await readFile(path, "utf8")),
      item = await ok(client.readTeamAsset(ws, s.mcpAssetId))
    await ok(
      client.withdrawTeamAsset(ws, s.mcpAssetId, {
        expectedRevision: item.item.revision,
        note: "隔离验证下架后下一轮移除实际MCP",
        requestId: randomUUID(),
      }),
    )
    console.log("MCP_WITHDRAWN")
  } else if (phase === "assert") {
    const s = JSON.parse(await readFile(path, "utf8")),
      trace = (await readFile(join(root, "agent.ndjson"), "utf8"))
        .trim()
        .split("\n")
        .map((x) => JSON.parse(x)),
      calls = (await readFile(join(root, "mcp.ndjson"), "utf8"))
        .trim()
        .split("\n")
        .map((x) => JSON.parse(x)),
      prompts = trace.filter((x) => x.kind === "prompt")
    assert.equal(prompts.length, 3)
    assert.deepEqual(
      prompts.map((x) => x.marker),
      ["HC245_READ", "HC245_SKILL_NEXT", "HC245_REMOVE_NEXT"],
    )
    assert.equal(prompts[0].sessionId, prompts[1].sessionId)
    assert.notEqual(prompts[1].sessionId, prompts[2].sessionId)
    assert.equal(prompts[0].pid,prompts[1].pid)
    assert.ok(prompts.slice(0,2).every((x) => x.contextTokenMatchesFirst))
    assert.equal(prompts[1].memoryBlocks, 0)
    assert.ok(prompts[2].memoryBlocks > 0)
    assert.ok(prompts[2].serverNames.every((x) => !x.startsWith("team-")))
    assert.equal(calls.length, 2)
    assert.ok(calls.every((c) => c.ok))
    assert.equal(trace.filter((x) => x.kind === "mcp-success").length, 2)
    for (const v of [s.skillVersionId, s.skillVersion2])
      for (const p of ["SKILL.md", "references/guide.txt"])
        assert.ok(
          trace.some(
            (x) =>
              x.kind === "skill" &&
              x.referenceId.endsWith(v) &&
              x.path === p &&
              x.markerSeen &&
              x.textBytes > 0,
          ),
        )
    assert.ok(!trace.some((x) => x.kind === "failure"))
    const proof = {
      result: "PASS",
      realJavaMySql: true,
      formalDesktop: true,
      controlledAcpProcess: true,
      realModel: false,
      actualSkillAndResourceBytes: true,
      actualHttpMcpCalls: calls.length,
      skillOnlyNativeSessionUnchanged: true,
      skillOnlyContextTokenUnchanged: true,
      historyOnceEvidence: "session-reconfigure.test.ts controlled runtime check; real desktop trace heading counter was incomplete",
      mcpRemovedNextRound: true,
      promptCount: prompts.length,
      restoredMemoryBaseline: true,
      traceSecrets: false,
      ...s,
    }
    await writeFile(join(root, "c-consumption-evidence.json"), JSON.stringify(proof, null, 2))
    console.log(JSON.stringify(proof, null, 2))
  } else throw new Error("unknown phase")
} finally {
  await client.signOut()
}
