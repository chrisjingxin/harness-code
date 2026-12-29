/** 供会话视图和宿主共用的执行数据。由装配方传入协议类型，纯契约入口无需加载协议包。 */
export type LocalDirectoryStatus = "checking" | "ready" | "confirmation-required" | "invalid" | "unavailable"

export type ExecutionAvailability = {
  readonly available: boolean
  readonly reason?: string
  readonly directoryStatus?: LocalDirectoryStatus
}

export type ExecutionTool<Tool> = Omit<Tool, "rawMeta"> & { readonly parentToolCallId?: string }

export type ExecutionPermission<Permission extends { readonly options: readonly unknown[] }, Tool> =
  Omit<Permission, "rawMeta" | "tool" | "options"> & {
    readonly tool?: Tool
    readonly options: readonly (Omit<Permission["options"][number], "rawMeta"> & {
      /** 授权范围依次表示仅此操作、当前会话和本机工程目录。 */
      readonly scope?: "once" | "thread" | "project"
    })[]
  }

type VisibleSessionFields =
  | "connected" | "modes" | "currentModeId" | "models" | "configOptions" | "availableCommands"
  | "plans" | "usage" | "restoreStatus" | "setupDiagnostics"

/** 仅保留页面所需的可序列化能力，不公开 Agent 配置或进程信息。 */
export type ExecutionSessionState<State extends Record<"connected", boolean>> =
  Pick<State, Extract<keyof State, VisibleSessionFields>> & {
    readonly providerId: string
    readonly sessionTitle?: string | null
    readonly supportsImagePrompt?: boolean
  }

export type ExecutionRunSummary = {
  readonly durationMs?: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedTokens?: number
  readonly usageIncomplete?: boolean
  readonly agentName?: string
  readonly completedAtMs?: number
  readonly backendRunId?: string
  readonly forkRecordId?: string
}

/** 控制工作台会话页面的可选能力开关（默认桌面端开启 git 与 checkpoints，按需启用 trace 与 fork）。 */
export type WorkbenchSessionFeatures = {
  readonly git?: boolean
  readonly checkpoints?: boolean
  readonly trace?: boolean
  readonly fork?: boolean
}
