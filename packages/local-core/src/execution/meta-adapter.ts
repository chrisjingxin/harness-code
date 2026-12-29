/**
 * 【功能定义】特定 Agent `_meta` 扩展解析与运行指标提取适配器接口。
 * 【协作边界】供 `@workbench/local-core` 消费并由外层宿主适配器注入，
 *           确保本机执行核心不硬编码任何具体 Agent 标识或私有协议细节。
 */
import type { LocalAcpConfigOption } from "@workbench/acp-runtime/types"
import type {
  RuntimeInspectionAgentsSection,
  RuntimeInspectionMcpSection,
  RuntimeInspectionModelsSection,
  RuntimeInspectionSkillsSection,
  RuntimeInspectionStatusSection,
} from "../contracts/index.js"

export type ParsedAdapterInspectionPayload = {
  readonly models: RuntimeInspectionModelsSection
  readonly mcp: RuntimeInspectionMcpSection
  readonly skills: RuntimeInspectionSkillsSection
  readonly agents: RuntimeInspectionAgentsSection
  readonly status: Omit<RuntimeInspectionStatusSection, "connected" | "providerId" | "providerLabel">
}

export type ParsedAdapterForkPayload = {
  readonly sessionId: string
  readonly created: boolean
  readonly sourceSessionId?: string
  readonly sourceRunId?: string
  readonly sourceRecordId?: string
}

export interface AcpMetaAdapter {
  readonly providerId: string
  readonly displayName?: string
  readonly steerRpcMethod?: string
  readonly inspectRpcMethod?: string
  readonly forkRpcMethod?: string
  parseAgentCapabilities?(agentCapabilities: unknown): { readonly capabilities: readonly string[] } | undefined
  supportsSteering?(
    clientMeta: unknown,
    agentCapabilities: unknown,
    configOptions: readonly LocalAcpConfigOption[],
  ): boolean
  parseCommand?(meta: unknown): { readonly ephemeral?: boolean } | undefined
  parseApproval?(meta: unknown): { readonly scope?: string } | undefined
  parseParent?(meta: unknown): { readonly toolCallId: string } | undefined
  parseRun?(meta: unknown): {
    readonly runId?: string
    readonly forkRecordId?: string
    readonly usage?: {
      readonly inputTokens?: number
      readonly outputTokens?: number
      readonly cachedTokens?: number
      readonly usageIncomplete?: boolean
    }
    readonly durationMs?: number
  } | undefined
  parseInspectSnapshot?(raw: unknown): ParsedAdapterInspectionPayload | undefined
  parseForkResult?(raw: unknown): ParsedAdapterForkPayload | undefined
}
