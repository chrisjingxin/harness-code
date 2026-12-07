/**
 * 桌面本机 ACP 执行宿主装配器。
 *
 * 【功能定义】将通用 `@workbench/local-core` 运行时与默认实例 `@workbench/harness-acp`
 * 装配为桌面主进程可执行运行时。
 */
import { join } from "node:path"
import {
  createLocalAgentRegistry,
  createLocalExecutionRuntime,
  createStandaloneLocalAcpHost,
  resolveLocalAcpCommand,
  type AcpAgentDescriptor,
  type AcpAgentDiscoveryOptions,
  type AcpAgentHostHints,
  type AcpAgentResolution,
  type LocalExecutionRuntime,
  type LocalExecutionRuntimeHandle,
} from "@workbench/local-core"
import type { AcpAgentRegistry, AgentCommand, LocalAcpHost } from "@workbench/acp-runtime"
import { harnessAcpDescriptor } from "@workbench/harness-acp"

export type {
  AcpAgentDescriptor,
  AcpAgentDiscoveryOptions,
  AcpAgentHostHints,
  AcpAgentResolution,
}

export type DesktopLocalAgentRegistryOptions = {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly bindingDirectory?: string
  readonly descriptors?: readonly AcpAgentDescriptor[]
  readonly discoveryOptions?: AcpAgentDiscoveryOptions
}

export function createDesktopLocalAgentRegistry(options: DesktopLocalAgentRegistryOptions = {}): AcpAgentRegistry {
  return createLocalAgentRegistry({
    ...options,
    descriptors: options.descriptors ?? [harnessAcpDescriptor],
  })
}

export function resolveDesktopLocalAcpCommand(
  env: Readonly<Record<string, string | undefined>> = process.env,
  discoveryOptions?: AcpAgentDiscoveryOptions,
): AgentCommand | undefined {
  return resolveLocalAcpCommand([harnessAcpDescriptor], env, discoveryOptions)
}

export function createDesktopLocalAcpHost(
  env: Readonly<Record<string, string | undefined>> = process.env,
  bindingDirectory?: string,
): LocalAcpHost {
  return createStandaloneLocalAcpHost([harnessAcpDescriptor], env, bindingDirectory)
}

export type DesktopLocalExecutionRuntime = LocalExecutionRuntimeHandle

export function createDesktopLocalExecutionRuntime(
  env: Readonly<Record<string, string | undefined>>,
  userDataDir: string,
  options?: Omit<DesktopLocalAgentRegistryOptions, "env" | "bindingDirectory">,
): DesktopLocalExecutionRuntime {
  return createLocalExecutionRuntime(env, userDataDir, {
    ...options,
    bindingDirectory: undefined,
    descriptors: options?.descriptors ?? [harnessAcpDescriptor],
  } as Omit<DesktopLocalAgentRegistryOptions, "env" | "bindingDirectory">)
}
export type { LocalExecutionRuntime }
