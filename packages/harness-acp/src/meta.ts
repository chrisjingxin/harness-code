/**
 * Harness `_meta.harnessCode` 扩展元数据解析辅助函数。
 *
 * 【功能定义】把 Harness Agent 在 ACP 帧 `_meta.harnessCode` 中附带的工作流、计划、目标、
 * 思考、命令来源、子代理归属与审批语义整理成强类型只读对象，缺失或畸形时安全忽略。
 * 【协作边界】纯数据解析，不持有会话或连接状态，也不要求其他 Agent 产生这些字段。
 */
import type { AcpAgentHostHints, LocalAcpConfigOption } from "@workbench/acp-runtime"

export const HARNESS_EXT_KEY = "harnessCode" as const
export const HARNESS_EXT_VERSION = 1 as const

/** 客户端声明的 `_meta.harnessCode` 能力列表，与 Python 侧 `ext.py` 对齐。 */
export const HARNESS_CLIENT_EXTENSION_CAPABILITIES = {
  version: HARNESS_EXT_VERSION,
  capabilities: [
    "approval",
    "runSummary",
    "sessionSummary",
    "subagent",
    "goal",
    "commands",
    "steering",
    "inspect",
    "fork",
  ] as const,
} as const

/** Harness 推荐开启的宿主客户端能力提示：表单交互、工作区文件与自动新建兜底恢复。 */
export const HARNESS_HOST_HINTS: AcpAgentHostHints = {
  enableElicitation: true,
  extraClientCapabilitiesMeta: { [HARNESS_EXT_KEY]: HARNESS_CLIENT_EXTENSION_CAPABILITIES },
  enableClientFs: true,
  promptTurnIdMetaKey: "workbenchTurnId",
  restorePolicy: "fallback-new",
  shareProcessPerWorkspace: true,
}

export type HarnessAgentCapabilitiesMeta = {
  readonly version: number
  readonly capabilities: readonly string[]
}

export type HarnessCommandMeta = {
  readonly id?: string
  readonly source?: string
  readonly requestedSkillId?: string
  readonly pluginId?: string
  readonly commandName?: string
  readonly historyChanged?: boolean
  readonly ephemeral?: boolean
}

export type HarnessApprovalMeta = {
  readonly type?: string
  readonly requestId?: string
  readonly description?: string
  readonly scope?: string
}

export type HarnessParentMeta = {
  readonly toolCallId: string
  readonly executionId: string
  readonly agentId?: string
}

export type HarnessRunUsageMeta = {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedTokens?: number
  readonly usageIncomplete?: boolean
}

export type HarnessRunMeta = {
  readonly runId?: string
  readonly forkRecordId?: string
  readonly usage?: HarnessRunUsageMeta
  readonly durationMs?: number
  readonly workflow?: string
  readonly plan?: unknown
  readonly goal?: unknown
  readonly thinking?: unknown
  readonly context?: Readonly<Record<string, unknown>>
}

export type HarnessInspectSnapshotPayload = {
  readonly models: {
    readonly available: boolean
    readonly reason?: string | null
    readonly defaultProfileId: string | null
    readonly selectedProfileId: string | null
    readonly threadBindingLabel?: string | null
    readonly profiles: readonly {
      readonly id: string
      readonly label: string
      readonly provider: string
      readonly model: string
      readonly contextWindowTokens?: number | null
      readonly isDefault?: boolean
      readonly available?: boolean
      readonly unavailableReason?: string | null
      readonly capabilities?: readonly string[]
    }[]
  }
  readonly mcp: {
    readonly servers: readonly {
      readonly name: string
      readonly transport?: string | null
      readonly status: string
      readonly toolNames: readonly string[]
      readonly toolCount: number
      readonly source?: string | null
      readonly error?: string | null
    }[]
    readonly totalTools: number
    readonly diagnostics: readonly string[]
  }
  readonly skills: {
    readonly snapshotId?: string | null
    readonly count: number
    readonly skills: readonly {
      readonly id: string
      readonly name: string
      readonly description: string
      readonly source: string
      readonly enabled: boolean
      readonly userInvocable: boolean
      readonly argumentHint?: string | null
    }[]
    readonly diagnostics: readonly string[]
  }
  readonly agents: {
    readonly snapshotId?: string | null
    readonly agents: readonly {
      readonly id: string
      readonly name: string
      readonly description: string
      readonly source: string
      readonly modelProfileId?: string | null
      readonly approvalMode?: string | null
      readonly readonly?: boolean
      readonly tools?: readonly string[]
    }[]
    readonly diagnostics: readonly string[]
  }
  readonly status: {
    readonly agentVersion?: string | null
    readonly workspace?: string | null
    readonly nativeSessionId?: string | null
    readonly approvalMode?: string | null
    readonly defaultApprovalMode?: string | null
    readonly workflow?: string | null
    readonly sessionBusy: boolean
    readonly echoMode: boolean
    readonly startupError?: string | null
    readonly diagnosticsLevel?: string | null
    readonly configPaths: readonly string[]
    readonly explicitConfigPath?: string | null
    readonly capabilities: readonly string[]
  }
}

export type HarnessForkResultPayload = {
  readonly sessionId: string
  readonly created: boolean
  readonly sourceSessionId?: string
  readonly sourceRunId?: string
  readonly sourceRecordId?: string
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function readHarnessNamespace(meta: unknown): Record<string, unknown> | undefined {
  const root = asRecord(meta)
  if (!root) return undefined
  const direct = asRecord(root[HARNESS_EXT_KEY])
  if (direct) return direct
  const nestedMeta = asRecord(root._meta)
  return nestedMeta ? asRecord(nestedMeta[HARNESS_EXT_KEY]) : undefined
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** 解析握手响应 `agentCapabilities._meta.harnessCode` 中的版本与能力清单。 */
export function parseHarnessAgentCapabilitiesMeta(agentCapabilities: unknown): HarnessAgentCapabilitiesMeta | undefined {
  const ns = readHarnessNamespace(agentCapabilities)
  if (!ns) return undefined
  if (typeof ns.version !== "number" || !Number.isInteger(ns.version) || ns.version !== HARNESS_EXT_VERSION) {
    return undefined
  }
  if (!Array.isArray(ns.capabilities)) return undefined
  return {
    version: ns.version,
    capabilities: ns.capabilities.filter((item): item is string => typeof item === "string" && item.length > 0),
  }
}

/** 解析斜杠命令或内置命令响应上的 `_meta.harnessCode`（含来源、插件与历史变更标志）。 */
export function parseHarnessCommandMeta(meta: unknown): HarnessCommandMeta | undefined {
  const ns = readHarnessNamespace(meta)
  if (!ns) return undefined
  const cmd = asRecord(ns.command)
  const id = readNonEmptyString(ns.id)
  const source = readNonEmptyString(ns.source)
  const requestedSkillId = readNonEmptyString(ns.requestedSkillId)
  const pluginId = readNonEmptyString(ns.pluginId)
  const commandName = readNonEmptyString(cmd?.name)
  const historyChanged = typeof cmd?.historyChanged === "boolean" ? cmd.historyChanged : undefined
  const ephemeral = typeof ns.ephemeral === "boolean"
    ? ns.ephemeral
    : typeof cmd?.ephemeral === "boolean"
      ? cmd.ephemeral
      : undefined
  if (!id && !source && !requestedSkillId && !pluginId && !commandName && historyChanged === undefined && ephemeral === undefined) {
    return undefined
  }
  return {
    ...(id ? { id } : {}),
    ...(source ? { source } : {}),
    ...(requestedSkillId ? { requestedSkillId } : {}),
    ...(pluginId ? { pluginId } : {}),
    ...(commandName ? { commandName } : {}),
    ...(historyChanged !== undefined ? { historyChanged } : {}),
    ...(ephemeral !== undefined ? { ephemeral } : {}),
  }
}

/** 解析权限请求或选项上的 `_meta.harnessCode.approval` 与范围说明。 */
export function parseHarnessApprovalMeta(meta: unknown): HarnessApprovalMeta | undefined {
  const ns = readHarnessNamespace(meta)
  if (!ns) return undefined
  const approval = asRecord(ns.approval)
  const type = readNonEmptyString(approval?.type)
  const requestId = readNonEmptyString(approval?.requestId)
  const description = readNonEmptyString(approval?.description)
  const scope = readNonEmptyString(ns.scope) ?? readNonEmptyString(approval?.scope)
  if (!type && !requestId && !description && !scope) return undefined
  return {
    ...(type ? { type } : {}),
    ...(requestId ? { requestId } : {}),
    ...(description ? { description } : {}),
    ...(scope ? { scope } : {}),
  }
}

/** 解析子代理工具卡上的 `_meta.harnessCode.parent` 归属。 */
export function parseHarnessParentMeta(meta: unknown): HarnessParentMeta | undefined {
  const ns = readHarnessNamespace(meta)
  const parent = asRecord(ns?.parent)
  if (!parent) return undefined
  const toolCallId = readNonEmptyString(parent.toolCallId)
  const executionId = readNonEmptyString(parent.executionId)
  if (!toolCallId || !executionId) return undefined
  const agentId = readNonEmptyString(parent.agentId)
  return {
    toolCallId,
    executionId,
    ...(agentId ? { agentId } : {}),
  }
}

/** 解析 `session/prompt` 终态响应上的 `_meta.harnessCode.run`（用量、耗时、权威 runId、workflow/plan/goal/thinking）。 */
export function parseHarnessRunMeta(meta: unknown): HarnessRunMeta | undefined {
  const ns = readHarnessNamespace(meta)
  if (!ns) return undefined
  const run = asRecord(ns.run)
  if (!run && ns.workflow === undefined && ns.plan === undefined && ns.goal === undefined && ns.thinking === undefined) {
    return undefined
  }
  const context = asRecord(run?.context)
  const usageDetail = asRecord(context?.usage_detail)
  const rawUsage = usageDetail ?? asRecord(run?.usage)
  const hasExplicitInput = rawUsage !== undefined && ("inputTokens" in rawUsage || "input_tokens" in rawUsage)
  const hasExplicitOutput = rawUsage !== undefined && ("outputTokens" in rawUsage || "output_tokens" in rawUsage)
  const rawInputVal = rawUsage?.inputTokens ?? rawUsage?.input_tokens
  const rawOutputVal = rawUsage?.outputTokens ?? rawUsage?.output_tokens
  const inputTokens = readFiniteNumber(rawInputVal)
  const outputTokens = readFiniteNumber(rawOutputVal)
  const cachedTokens = readFiniteNumber(
    rawUsage?.cachedTokens ?? rawUsage?.cached_tokens ?? rawUsage?.cached_read_tokens,
  )
  const inputComplete = rawUsage?.input_complete ?? rawUsage?.inputComplete
  const outputComplete = rawUsage?.output_complete ?? rawUsage?.outputComplete
  const usageIncomplete = inputComplete === false || outputComplete === false
  // 若 usage_detail 明确报告 null（网关未返回用量），绝不编造 0 值。
  const gatewayOmittedBoth = usageDetail !== undefined && rawInputVal === null && rawOutputVal === null
  const usage: HarnessRunUsageMeta | undefined = !gatewayOmittedBoth
    && (inputTokens !== undefined || outputTokens !== undefined)
    ? {
        ...(inputTokens !== undefined ? { inputTokens } : (hasExplicitInput && rawInputVal === null ? {} : { inputTokens: 0 })),
        ...(outputTokens !== undefined ? { outputTokens } : (hasExplicitOutput && rawOutputVal === null ? {} : { outputTokens: 0 })),
        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
        ...(usageIncomplete ? { usageIncomplete: true } : {}),
      }
    : undefined
  const runId = readNonEmptyString(run?.run_id ?? run?.runId)
  const forkRecordId = readNonEmptyString(run?.fork_record_id ?? run?.forkRecordId)
  const durationMs = readFiniteNumber(run?.durationMs ?? run?.duration_ms)
  const workflow = readNonEmptyString(context?.workflow ?? run?.workflow ?? ns.workflow)
  const plan = context?.plan ?? run?.plan ?? ns.plan
  const goal = context?.goal ?? run?.goal ?? ns.goal
  const thinking = context?.thinking ?? run?.thinking ?? ns.thinking
  return {
    ...(runId ? { runId } : {}),
    ...(forkRecordId ? { forkRecordId } : {}),
    ...(usage ? { usage } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(workflow ? { workflow } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(goal !== undefined ? { goal } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(context ? { context } : {}),
  }
}

function readStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  return value
    .map(item => (typeof item === "string" ? item : item && typeof item === "object" ? JSON.stringify(item) : ""))
    .filter(item => item.length > 0)
}

/** 解析 `_harnessCode/inspect` 返回的五合一只读运行态快照。 */
export function parseHarnessInspectSnapshot(raw: unknown): HarnessInspectSnapshotPayload | undefined {
  const root = asRecord(raw)
  if (!root) return undefined
  const rawModels = asRecord(root.models)
  const rawMcp = asRecord(root.mcp)
  const rawSkills = asRecord(root.skills)
  const rawAgents = asRecord(root.agents)
  const rawStatus = asRecord(root.status)
  const rawSession = asRecord(root.session)
  if (!rawModels && !rawMcp && !rawSkills && !rawAgents && !rawStatus) return undefined

  const profiles = Array.isArray(rawModels?.profiles)
    ? rawModels.profiles
        .map(item => {
          const rec = asRecord(item)
          if (!rec) return null
          const id = readNonEmptyString(rec.profile_id ?? rec.id)
          if (!id) return null
          const model = readNonEmptyString(rec.model) ?? id
          const provider = readNonEmptyString(rec.provider_label ?? rec.provider) ?? "未知提供方"
          const label = readNonEmptyString(rec.label) ?? `${id} (${model})`
          const contextWindowTokens = readFiniteNumber(rec.context_window_tokens ?? rec.contextWindowTokens)
          return {
            id,
            label,
            provider,
            model,
            ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
            ...(typeof rec.is_default === "boolean" ? { isDefault: rec.is_default } : {}),
            ...(typeof rec.available === "boolean" ? { available: rec.available } : {}),
            unavailableReason: readNonEmptyString(rec.unavailable_reason ?? rec.unavailableReason) ?? null,
            capabilities: readStringArray(rec.capabilities),
          }
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
    : []

  const threadSelection = asRecord(rawModels?.thread_selection)
  const lastRunBinding = asRecord(rawModels?.last_run_binding)
  const selectedProfileId =
    readNonEmptyString(rawSession?.selected_model_id)
    ?? readNonEmptyString(threadSelection?.profile_id)
    ?? readNonEmptyString(rawModels?.default_profile_id)
    ?? null
  const threadBindingLabel = lastRunBinding
    ? [readNonEmptyString(lastRunBinding.profile_id), readNonEmptyString(lastRunBinding.model)].filter(Boolean).join(" · ") || null
    : null

  const mcpServers = Array.isArray(rawMcp?.servers)
    ? rawMcp.servers
        .map(item => {
          const rec = asRecord(item)
          if (!rec) return null
          const name = readNonEmptyString(rec.name)
          if (!name) return null
          const toolNames = readStringArray(rec.tool_names ?? rec.toolNames)
          return {
            name,
            transport: readNonEmptyString(rec.transport) ?? null,
            status: readNonEmptyString(rec.status) ?? "unknown",
            toolNames,
            toolCount: readFiniteNumber(rec.tool_count ?? rec.toolCount) ?? toolNames.length,
            source: readNonEmptyString(rec.source) ?? null,
            error: readNonEmptyString(rec.error) ?? null,
          }
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
    : []

  const skillsSnapshot = asRecord(rawSkills?.snapshot)
  const skillsList = Array.isArray(rawSkills?.skills)
    ? rawSkills.skills
        .map(item => {
          const rec = asRecord(item)
          if (!rec) return null
          const id = readNonEmptyString(rec.id ?? rec.name)
          if (!id) return null
          return {
            id,
            name: readNonEmptyString(rec.name) ?? id,
            description: typeof rec.description === "string" ? rec.description : "",
            source: readNonEmptyString(rec.source) ?? "builtin",
            enabled: rec.enabled !== false,
            userInvocable: rec.user_invocable !== false && rec.userInvocable !== false,
            argumentHint: readNonEmptyString(rec.argument_hint ?? rec.argumentHint) ?? null,
          }
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
    : []

  const agentsList = Array.isArray(rawAgents?.agents)
    ? rawAgents.agents
        .map(item => {
          const rec = asRecord(item)
          if (!rec) return null
          const id = readNonEmptyString(rec.id ?? rec.agent_id)
          if (!id) return null
          return {
            id,
            name: readNonEmptyString(rec.name) ?? id,
            description: typeof rec.description === "string" ? rec.description : "",
            source: readNonEmptyString(rec.source) ?? "builtin",
            modelProfileId: readNonEmptyString(rec.model_profile_id ?? rec.modelProfileId) ?? null,
            approvalMode: readNonEmptyString(rec.approval_mode ?? rec.approvalMode) ?? null,
            ...(typeof rec.readonly === "boolean" ? { readonly: rec.readonly } : {}),
            ...(Array.isArray(rec.tools) ? { tools: readStringArray(rec.tools) } : {}),
          }
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
    : []

  const diagRecord = asRecord(rawStatus?.diagnostics)
  return {
    models: {
      available: rawModels?.available !== false,
      reason: readNonEmptyString(rawModels?.reason) ?? null,
      defaultProfileId: readNonEmptyString(rawModels?.default_profile_id) ?? null,
      selectedProfileId,
      threadBindingLabel,
      profiles,
    },
    mcp: {
      servers: mcpServers,
      totalTools: readFiniteNumber(rawMcp?.total_tools) ?? mcpServers.reduce((acc, s) => acc + s.toolCount, 0),
      diagnostics: readStringArray(rawMcp?.diagnostics),
    },
    skills: {
      snapshotId: readNonEmptyString(skillsSnapshot?.id) ?? null,
      count: readFiniteNumber(skillsSnapshot?.count) ?? skillsList.length,
      skills: skillsList,
      diagnostics: readStringArray(rawSkills?.diagnostics),
    },
    agents: {
      snapshotId: readNonEmptyString(rawAgents?.snapshot_id) ?? null,
      agents: agentsList,
      diagnostics: readStringArray(rawAgents?.diagnostics),
    },
    status: {
      agentVersion: readNonEmptyString(rawStatus?.agent_version) ?? null,
      workspace: readNonEmptyString(rawStatus?.workspace) ?? null,
      nativeSessionId: readNonEmptyString(rawSession?.session_id) ?? null,
      approvalMode: readNonEmptyString(rawSession?.approval_mode) ?? readNonEmptyString(rawStatus?.default_approval_mode) ?? null,
      defaultApprovalMode: readNonEmptyString(rawStatus?.default_approval_mode) ?? null,
      workflow: readNonEmptyString(rawSession?.workflow) ?? null,
      sessionBusy: rawSession?.busy === true,
      echoMode: rawStatus?.echo_mode === true,
      startupError: readNonEmptyString(rawStatus?.startup_error) ?? null,
      diagnosticsLevel: readNonEmptyString(diagRecord?.level) ?? null,
      configPaths: readStringArray(rawStatus?.config_paths),
      explicitConfigPath: readNonEmptyString(rawStatus?.explicit_config_path) ?? null,
      capabilities: readStringArray(rawStatus?.capabilities),
    },
  }
}

/** 解析 `_harnessCode/fork` 返回的新原生会话结果。 */
export function parseHarnessForkResult(raw: unknown): HarnessForkResultPayload | undefined {
  const root = asRecord(raw)
  if (!root) return undefined
  const sessionId = readNonEmptyString(root.sessionId)
  if (!sessionId) return undefined
  return {
    sessionId,
    created: root.created === true,
    ...(readNonEmptyString(root.sourceSessionId) ? { sourceSessionId: readNonEmptyString(root.sourceSessionId) } : {}),
    ...(readNonEmptyString(root.sourceRunId) ? { sourceRunId: readNonEmptyString(root.sourceRunId) } : {}),
    ...(readNonEmptyString(root.sourceRecordId) ? { sourceRecordId: readNonEmptyString(root.sourceRecordId) } : {}),
  }
}

/** 解析 `SessionInfo._meta.harnessCode.summary` 会话摘要扩展。 */
export function parseHarnessSessionSummaryMeta(meta: unknown): Readonly<Record<string, unknown>> | undefined {
  const ns = readHarnessNamespace(meta)
  return asRecord(ns?.summary)
}

/** 从 ACP `configOptions` 中识别 Harness 工作流配置项（`build` / `compose`）。 */
export function extractHarnessWorkflowOption(configOptions: readonly LocalAcpConfigOption[]): LocalAcpConfigOption | undefined {
  return configOptions.find(opt => opt.id === "workflow" || opt.category === "harness.workflow")
}

/** 从 ACP `configOptions` 中识别思考级别/开关配置项。 */
export function extractHarnessThinkingOption(configOptions: readonly LocalAcpConfigOption[]): LocalAcpConfigOption | undefined {
  return configOptions.find(opt => opt.id === "thought_level" || opt.id === "thinking" || opt.category === "thought_level")
}

/** 供通用本机执行协调器注入的 Harness 扩展元数据适配器。 */
export const harnessMetaAdapter = {
  providerId: "harness" as const,
  displayName: "Harness Code" as const,
  steerRpcMethod: "_harnessCode/steer" as const,
  inspectRpcMethod: "_harnessCode/inspect" as const,
  forkRpcMethod: "_harnessCode/fork" as const,
  parseAgentCapabilities: parseHarnessAgentCapabilitiesMeta,
  supportsSteering: (
    clientMeta: unknown,
    agentCapabilities: unknown,
    configOptions: readonly LocalAcpConfigOption[],
  ): boolean => Boolean(
    parseHarnessAgentCapabilitiesMeta(clientMeta)?.capabilities.includes("steering")
    && parseHarnessAgentCapabilitiesMeta(agentCapabilities)?.capabilities.includes("steering")
    && extractHarnessWorkflowOption(configOptions)?.currentValue !== "compose",
  ),
  parseCommand: parseHarnessCommandMeta,
  parseApproval: parseHarnessApprovalMeta,
  parseParent: parseHarnessParentMeta,
  parseRun: parseHarnessRunMeta,
  parseInspectSnapshot: parseHarnessInspectSnapshot,
  parseForkResult: parseHarnessForkResult,
} as const
