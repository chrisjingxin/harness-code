/**
 * 【功能定义】特定 Agent `_meta` 扩展解析与运行指标提取适配器接口。
 * 【协作边界】供 `@workbench/local-core` 消费并由外部适配器（如 `@workbench/harness-acp`）注入，
 *           确保本机执行核心不硬编码任何具体 Agent 标识或私有协议细节。
 */
import type { LocalAcpConfigOption } from "@workbench/acp-runtime/types"

export interface AcpMetaAdapter {
  readonly providerId: string
  readonly displayName?: string
  readonly steerRpcMethod?: string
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
    readonly usage?: { readonly inputTokens: number; readonly outputTokens: number; readonly cachedTokens?: number }
    readonly durationMs?: number
  } | undefined
}
