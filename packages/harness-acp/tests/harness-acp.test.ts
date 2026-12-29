/** `@workbench/harness-acp` 描述符、`agent/.venv` 命令探测与 `_meta.harnessCode` 解析测试。 */
import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  HARNESS_CLIENT_EXTENSION_CAPABILITIES,
  HARNESS_HOST_HINTS,
  harnessAcpDescriptor,
  parseHarnessAgentCapabilitiesMeta,
  parseHarnessApprovalMeta,
  parseHarnessCommandMeta,
  parseHarnessParentMeta,
  parseHarnessRunMeta,
  parseHarnessSessionSummaryMeta,
  parseHarnessInspectSnapshot,
  parseHarnessForkResult,
  resolveHarnessCommand,
  resolveHarnessTraceRootDir,
} from "../dist/index.js"

async function makeExecutable(filePath: string, content = "#!/bin/sh\nexit 0\n"): Promise<void> {
  await writeFile(filePath, content, "utf8")
  if (process.platform !== "win32") await chmod(filePath, 0o755)
}

test("Harness 客户端提示开启 elicitation 与 fs 能力，并导出完整扩展能力声明", () => {
  assert.equal(harnessAcpDescriptor.id, "harness")
  assert.equal(HARNESS_HOST_HINTS.enableElicitation, true)
  assert.equal(HARNESS_HOST_HINTS.enableClientFs, true)
  assert.equal(HARNESS_HOST_HINTS.restorePolicy, "fallback-new")
  assert.equal(HARNESS_HOST_HINTS.shareProcessPerWorkspace, true)
  assert.equal(HARNESS_CLIENT_EXTENSION_CAPABILITIES.version, 1)
  assert.ok(HARNESS_CLIENT_EXTENSION_CAPABILITIES.capabilities.includes("approval"))
  assert.ok(HARNESS_CLIENT_EXTENSION_CAPABILITIES.capabilities.includes("goal"))
  assert.ok(HARNESS_CLIENT_EXTENSION_CAPABILITIES.capabilities.includes("inspect"))
  assert.ok(HARNESS_CLIENT_EXTENSION_CAPABILITIES.capabilities.includes("fork"))
})

test("resolveHarnessCommand 按 agent/.venv/bin/harness-agent -> agent/.venv python -m -> PATH 顺序探测", async () => {
  const root = await mkdtemp(join(tmpdir(), "hc-harness-acp-"))
  try {
    const isWin = process.platform === "win32"
    const agentDir = join(root, "repo", "agent")
    const venvBin = join(agentDir, ".venv", isWin ? "Scripts" : "bin")
    const agentPkg = join(agentDir, "harness_agent")
    const pathDir = join(root, "path-bin")
    await Promise.all([
      mkdir(venvBin, { recursive: true }),
      mkdir(agentPkg, { recursive: true }),
      mkdir(pathDir, { recursive: true }),
    ])

    // 1) 未找到任何可执行入口
    const missing = resolveHarnessCommand({ PATH: pathDir }, { searchFrom: [join(root, "repo")], includeDefaultGuiPath: false })
    assert.equal(missing.available, false)

    // 2) PATH 中的 harness-agent
    const pathCli = join(pathDir, isWin ? "harness-agent.exe" : "harness-agent")
    await makeExecutable(pathCli)
    const fromPath = resolveHarnessCommand({ PATH: pathDir }, { searchFrom: [join(root, "repo")], includeDefaultGuiPath: false })
    assert.equal(fromPath.available, true)
    if (fromPath.available) {
      assert.equal(fromPath.source, "path")
      assert.deepEqual(fromPath.command.args, ["acp"])
    }

    // 3) agent/.venv/bin/python3 -m harness_agent acp 优先于 PATH
    await writeFile(join(agentPkg, "__main__.py"), "print('ok')\n", "utf8")
    const py3 = join(venvBin, isWin ? "python.exe" : "python3")
    await makeExecutable(py3)
    const fromPy = resolveHarnessCommand({ PATH: pathDir }, { searchFrom: [join(root, "repo")], includeDefaultGuiPath: false })
    assert.equal(fromPy.available, true)
    if (fromPy.available) {
      assert.equal(fromPy.source, "venv-python")
      assert.equal(fromPy.command.executable, py3)
      assert.deepEqual(fromPy.command.args, ["-m", "harness_agent", "acp"])
      assert.equal(fromPy.command.env?.PYTHONSAFEPATH, "1")
      assert.equal(fromPy.command.env?.PYTHONPATH, agentDir)
    }

    // 4) agent/.venv/bin/harness-agent 最优先
    const venvCli = join(venvBin, isWin ? "harness-agent.exe" : "harness-agent")
    await makeExecutable(venvCli)
    const fromVenvCli = resolveHarnessCommand({ PATH: pathDir }, { searchFrom: [join(root, "repo")], includeDefaultGuiPath: false })
    assert.equal(fromVenvCli.available, true)
    if (fromVenvCli.available) {
      assert.equal(fromVenvCli.source, "venv-cli")
      assert.equal(fromVenvCli.command.executable, venvCli)
      assert.deepEqual(fromVenvCli.command.args, ["acp"])
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("_meta.harnessCode 解析辅助函数安全提取工作流/计划/目标/思考/命令与审批元数据", () => {
  assert.deepEqual(
    parseHarnessAgentCapabilitiesMeta({ _meta: { harnessCode: { version: 1, capabilities: ["approval", "goal", 123] } } }),
    { version: 1, capabilities: ["approval", "goal"] },
  )
  assert.equal(parseHarnessAgentCapabilitiesMeta({ _meta: { harnessCode: { version: 2, capabilities: [] } } }), undefined)

  assert.deepEqual(
    parseHarnessCommandMeta({
      harnessCode: {
        id: "builtin/goal",
        source: "builtin",
        requestedSkillId: "skill:demo",
        pluginId: "plugin-a",
        ephemeral: true,
        command: { name: "undo", historyChanged: true },
      },
    }),
    {
      id: "builtin/goal",
      source: "builtin",
      requestedSkillId: "skill:demo",
      pluginId: "plugin-a",
      ephemeral: true,
      commandName: "undo",
      historyChanged: true,
    },
  )

  assert.deepEqual(
    parseHarnessApprovalMeta({
      harnessCode: {
        approval: { type: "directory_trust", requestId: "req-1", description: "访问外部目录" },
        scope: "thread",
      },
    }),
    { type: "directory_trust", requestId: "req-1", description: "访问外部目录", scope: "thread" },
  )

  assert.deepEqual(
    parseHarnessParentMeta({
      harnessCode: { parent: { toolCallId: "t-1", executionId: "e-1", agentId: "sub-1" } },
    }),
    { toolCallId: "t-1", executionId: "e-1", agentId: "sub-1" },
  )
  assert.equal(parseHarnessParentMeta({ harnessCode: { parent: { toolCallId: "t-1" } } }), undefined)

  assert.deepEqual(
    parseHarnessRunMeta({
      harnessCode: {
        run: {
          usage: { input_tokens: 100, output_tokens: 40, cached_tokens: 20 },
          duration_ms: 850,
          context: { workflow: "compose", plan: { id: "p1" }, goal: { objective: "ok" }, thinking: "enabled" },
        },
      },
    }),
    {
      usage: { inputTokens: 100, outputTokens: 40, cachedTokens: 20 },
      durationMs: 850,
      workflow: "compose",
      plan: { id: "p1" },
      goal: { objective: "ok" },
      thinking: "enabled",
      context: { workflow: "compose", plan: { id: "p1" }, goal: { objective: "ok" }, thinking: "enabled" },
    },
  )

  assert.deepEqual(
    parseHarnessSessionSummaryMeta({ harnessCode: { summary: { brief: "已完成", turns: 3 } } }),
    { brief: "已完成", turns: 3 },
  )
  assert.equal(parseHarnessSessionSummaryMeta(null), undefined)
})

test("resolveHarnessCommand 在 Git worktree 目录下自动回溯发现主仓库的 agent/.venv", async () => {
  const root = await mkdtemp(join(tmpdir(), "hc-harness-acp-wt-"))
  try {
    const isWin = process.platform === "win32"
    const mainRepo = join(root, "main-repo")
    const worktreeRepo = join(root, "wt-repo")
    const worktreeGitMeta = join(mainRepo, ".git", "worktrees", "wt-repo")
    const agentDir = join(mainRepo, "agent")
    const venvBin = join(agentDir, ".venv", isWin ? "Scripts" : "bin")
    const venvCli = join(venvBin, isWin ? "harness-agent.exe" : "harness-agent")
    await Promise.all([
      mkdir(worktreeRepo, { recursive: true }),
      mkdir(worktreeGitMeta, { recursive: true }),
      mkdir(venvBin, { recursive: true }),
    ])
    await writeFile(join(worktreeGitMeta, "commondir"), "../..\n", "utf8")
    await writeFile(join(worktreeRepo, ".git"), `gitdir: ${worktreeGitMeta}\n`, "utf8")
    await makeExecutable(venvCli)

    const resolved = resolveHarnessCommand({ PATH: "" }, { searchFrom: [worktreeRepo], includeDefaultGuiPath: false })
    assert.equal(resolved.available, true)
    if (resolved.available) {
      assert.equal(resolved.source, "venv-cli")
      assert.equal(resolved.command.executable, venvCli)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("resolveHarnessCommand 优先探测随包分发的 Harness Agent 运行目录，并支持禁用内嵌探测", async () => {
  const root = await mkdtemp(join(tmpdir(), "hc-harness-acp-bundled-"))
  try {
    const isWin = process.platform === "win32"
    const bundledDir = join(root, "bundled-agent")
    const bundledPython = isWin
      ? join(bundledDir, "python", "python.exe")
      : join(bundledDir, "python", "bin", "python3")
    const repoAgentDir = join(root, "repo", "agent")
    const venvBin = join(repoAgentDir, ".venv", isWin ? "Scripts" : "bin")
    const venvCli = join(venvBin, isWin ? "harness-agent.exe" : "harness-agent")
    await Promise.all([
      mkdir(join(bundledDir, "python", ...(isWin ? [] : ["bin"])), { recursive: true }),
      mkdir(venvBin, { recursive: true }),
    ])
    await writeFile(join(bundledDir, "bundle-manifest.json"), JSON.stringify({ version: "0.2.0" }), "utf8")
    await makeExecutable(bundledPython)
    await makeExecutable(venvCli)

    // 1) HARNESS_BUNDLED_AGENT_DIR 优先于仓库 agent/.venv
    const fromEnv = resolveHarnessCommand(
      { PATH: "", HARNESS_BUNDLED_AGENT_DIR: bundledDir },
      { searchFrom: [join(root, "repo")], includeDefaultGuiPath: false },
    )
    assert.equal(fromEnv.available, true)
    if (fromEnv.available) {
      assert.equal(fromEnv.source, "bundled")
      assert.equal(fromEnv.command.executable, bundledPython)
      assert.deepEqual(fromEnv.command.args, ["-I", "-m", "harness_agent", "acp"])
      assert.equal(fromEnv.command.env?.PYTHONNOUSERSITE, "1")
      assert.equal(fromEnv.command.env?.PYTHONUTF8, "1")
    }

    // 2) options.bundledAgentDirs 可注入自定义打包目录
    const fromOption = resolveHarnessCommand(
      { PATH: "" },
      { searchFrom: [join(root, "repo")], bundledAgentDirs: [bundledDir], includeDefaultGuiPath: false },
    )
    assert.equal(fromOption.available, true)
    if (fromOption.available) {
      assert.equal(fromOption.source, "bundled")
      assert.equal(fromOption.command.executable, bundledPython)
    }

    // 3) includeBundled: false 时跳过打包目录，回落到仓库 agent/.venv
    const skipped = resolveHarnessCommand(
      { PATH: "", HARNESS_BUNDLED_AGENT_DIR: bundledDir },
      { searchFrom: [join(root, "repo")], bundledAgentDirs: [bundledDir], includeBundled: false, includeDefaultGuiPath: false },
    )
    assert.equal(skipped.available, true)
    if (skipped.available) {
      assert.equal(skipped.source, "venv-cli")
      assert.equal(skipped.command.executable, venvCli)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("parseHarnessRunMeta/parseHarnessInspectSnapshot/parseHarnessForkResult 与 resolveHarnessTraceRootDir 完整对齐契约", () => {
  // 1) usage_detail 明确返回 null 时绝不编造 0；部分完成时标记 usageIncomplete
  const omittedUsage = parseHarnessRunMeta({
    harnessCode: {
      run: {
        run_id: "run-99",
        fork_record_id: "rec-99",
        duration_ms: 420,
        context: {
          usage_detail: { input_tokens: null, output_tokens: null },
        },
      },
    },
  })
  assert.deepEqual(omittedUsage, {
    runId: "run-99",
    forkRecordId: "rec-99",
    durationMs: 420,
    context: { usage_detail: { input_tokens: null, output_tokens: null } },
  })

  const partialUsage = parseHarnessRunMeta({
    harnessCode: {
      run: {
        run_id: "run-100",
        fork_record_id: "rec-100",
        context: {
          usage_detail: {
            input_tokens: 512,
            output_tokens: 128,
            cached_read_tokens: 256,
            output_complete: false,
          },
        },
      },
    },
  })
  assert.deepEqual(partialUsage?.usage, {
    inputTokens: 512,
    outputTokens: 128,
    cachedTokens: 256,
    usageIncomplete: true,
  })
  assert.equal(partialUsage?.runId, "run-100")
  assert.equal(partialUsage?.forkRecordId, "rec-100")

  // 2) 五合一 inspect 快照解析
  const snapshot = parseHarnessInspectSnapshot({
    models: {
      available: true,
      default_profile_id: "default",
      profiles: [
        {
          profile_id: "default",
          provider_label: "Anthropic",
          model: "claude-sonnet-4-5",
          context_window_tokens: 200000,
          is_default: true,
          available: true,
          capabilities: ["tools", "thinking"],
        },
      ],
    },
    mcp: {
      servers: [{ name: "docs-mcp", transport: "stdio", status: "connected", tool_names: ["search_docs"], tool_count: 1 }],
      total_tools: 1,
      diagnostics: [],
    },
    skills: {
      snapshot: { id: "snap-skill-1", count: 1 },
      skills: [{ id: "review", name: "review", description: "代码审查", source: "workspace", enabled: true, user_invocable: true }],
      diagnostics: [],
    },
    agents: {
      snapshot_id: "snap-agent-1",
      agents: [{ id: "explorer", name: "explorer", description: "只读探索", source: "builtin", readonly: true, tools: ["read_file"] }],
      diagnostics: [],
    },
    status: {
      agent_version: "0.2.0",
      workspace: "/tmp/demo",
      default_approval_mode: "default",
      echo_mode: false,
      config_paths: ["/tmp/demo/.harness/config.toml"],
      capabilities: ["inspect", "fork"],
      diagnostics: { level: "info" },
    },
    session: {
      session_id: "sess-1",
      selected_model_id: "default",
      approval_mode: "auto_edit",
      workflow: "build",
      busy: false,
    },
  })
  assert.ok(snapshot)
  assert.equal(snapshot.models.selectedProfileId, "default")
  assert.equal(snapshot.models.profiles[0]!.contextWindowTokens, 200000)
  assert.equal(snapshot.mcp.servers[0]!.name, "docs-mcp")
  assert.equal(snapshot.skills.skills[0]!.name, "review")
  assert.equal(snapshot.agents.agents[0]!.readonly, true)
  assert.equal(snapshot.status.nativeSessionId, "sess-1")
  assert.equal(snapshot.status.approvalMode, "auto_edit")

  // 3) fork 结果与 trace 目录解析
  assert.deepEqual(
    parseHarnessForkResult({
      sessionId: "fork-sess-2",
      created: true,
      sourceSessionId: "sess-1",
      sourceRunId: "run-100",
      sourceRecordId: "rec-100",
    }),
    {
      sessionId: "fork-sess-2",
      created: true,
      sourceSessionId: "sess-1",
      sourceRunId: "run-100",
      sourceRecordId: "rec-100",
    },
  )
  assert.equal(resolveHarnessTraceRootDir({ HARNESS_HOME: "/tmp/custom-harness" }), join("/tmp/custom-harness", "trace"))
  assert.equal(resolveHarnessTraceRootDir({ HOME: "/tmp/custom-home" }), join("/tmp/custom-home", ".harness", "trace"))
})

test("resolveHarnessCommand 跳过已退役的 packages/agent 残留目录并命中顶层 agent/.venv", async () => {
  const root = await mkdtemp(join(tmpdir(), "hc-harness-retired-"))
  try {
    const isWin = process.platform === "win32"
    const binDir = isWin ? "Scripts" : "bin"
    const cliName = isWin ? "harness-agent.exe" : "harness-agent"
    const retiredCli = join(root, "repo", "packages", "agent", ".venv", binDir, cliName)
    const canonicalCli = join(root, "repo", "agent", ".venv", binDir, cliName)
    const searchSeed = join(root, "repo", "packages", "harness-acp", "dist")
    await Promise.all([
      mkdir(join(root, "repo", "packages", "agent", ".venv", binDir), { recursive: true }),
      mkdir(join(root, "repo", "agent", ".venv", binDir), { recursive: true }),
      mkdir(searchSeed, { recursive: true }),
    ])
    await Promise.all([makeExecutable(retiredCli), makeExecutable(canonicalCli)])
    const resolved = resolveHarnessCommand({ PATH: "" }, { searchFrom: [searchSeed], includeDefaultGuiPath: false })
    assert.equal(resolved.available, true)
    if (resolved.available) {
      assert.equal(resolved.command.executable, canonicalCli)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
