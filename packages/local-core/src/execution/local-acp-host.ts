/**
 * 【功能定义】通用本机 ACP 执行运行时与多代理注册表工厂。
 * 【协作边界】仅依赖 `@workbench/acp-runtime`，所有具体 Agent 描述符与账号模型凭据由宿主注入。
 */
import { join } from "node:path"
import {
  AcpAgentRegistry,
  LocalAcpHost,
  parseCustomAcpCommand,
  type AcpAgentDescriptor,
  type AcpAgentDiscoveryOptions,
  type AcpAgentHostHints,
  type AcpAgentResolution,
  type AgentCommand,
} from "@workbench/acp-runtime"
import type { ModelAuthProvider } from "../contracts/index.js"
import type { LocalExecutionProviderRegistryLike, LocalExecutionRuntime } from "./local-execution-coordinator.js"

export type {
  AcpAgentDescriptor,
  AcpAgentDiscoveryOptions,
  AcpAgentHostHints,
  AcpAgentResolution,
}

export type LocalAgentRegistryOptions = {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly bindingDirectory?: string
  readonly descriptors?: readonly AcpAgentDescriptor[]
  readonly discoveryOptions?: AcpAgentDiscoveryOptions
}

export function createLocalAgentRegistry(options: LocalAgentRegistryOptions = {}): AcpAgentRegistry {
  return new AcpAgentRegistry({
    env: options.env,
    bindingDirectory: options.bindingDirectory,
    descriptors: options.descriptors ?? [],
    discoveryOptions: options.discoveryOptions,
  })
}

export function resolveLocalAcpCommand(
  descriptors: readonly AcpAgentDescriptor[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  discoveryOptions?: AcpAgentDiscoveryOptions,
): AgentCommand | undefined {
  if (env.WORKBENCH_ACP_EXECUTABLE?.trim()) {
    return parseCustomAcpCommand(env)
  }
  for (const descriptor of descriptors) {
    const resolved = descriptor.resolveCommand(env, discoveryOptions)
    if (resolved.available) return resolved.command
  }
  return undefined
}

export function createStandaloneLocalAcpHost(
  descriptors: readonly AcpAgentDescriptor[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  bindingDirectory?: string,
): LocalAcpHost {
  const command = resolveLocalAcpCommand(descriptors, env)
  if (!command) return new LocalAcpHost()
  return new LocalAcpHost(command, {
    bindingDirectory,
    bindingNamespace: env.WORKBENCH_SERVICE_ORIGIN,
    enableElicitation: true,
    enableClientFs: true,
    restorePolicy: "fallback-new",
  })
}

export type LocalExecutionRuntimeHandle = {
  readonly localExecution: LocalExecutionRuntime
  readonly dispose: () => Promise<void>
}

/** 创建应用级多代理本机执行运行时；若提供 `modelAuth`，按账号动态注入模型环境。 */
export function createLocalExecutionRuntime(
  env: Readonly<Record<string, string | undefined>>,
  dataDir: string,
  options?: Omit<LocalAgentRegistryOptions, "env" | "bindingDirectory"> & {
    readonly modelAuth?: ModelAuthProvider
  },
): LocalExecutionRuntimeHandle {
  const bindingDirectory = join(dataDir, "local-acp-bindings")
  const baseRegistry = createLocalAgentRegistry({
    env,
    bindingDirectory,
    descriptors: options?.descriptors,
    discoveryOptions: options?.discoveryOptions,
  })

  if (!options?.modelAuth) {
    return {
      localExecution: { registry: baseRegistry },
      dispose: () => baseRegistry.close(),
    }
  }

  const modelAuth = options.modelAuth
  const accountRegistries = new Map<string, { envSignature: string; registry: AcpAgentRegistry }>()

  const getRegistryForAccount = async (accountId: string): Promise<AcpAgentRegistry> => {
    const extraEnv = await modelAuth.resolveAgentEnv(accountId)
    const entries = Object.entries(extraEnv).sort(([a], [b]) => a.localeCompare(b))
    const envSignature = JSON.stringify(entries)
    const cached = accountRegistries.get(accountId)
    if (cached && cached.envSignature === envSignature) {
      return cached.registry
    }
    if (cached) {
      await cached.registry.close().catch(() => {})
    }
    const registry = createLocalAgentRegistry({
      env: { ...env, ...extraEnv },
      bindingDirectory,
      descriptors: options?.descriptors,
      discoveryOptions: options?.discoveryOptions,
    })
    accountRegistries.set(accountId, { envSignature, registry })
    return registry
  }

  const registry: LocalExecutionProviderRegistryLike = {
    listProviders: () => baseRegistry.listProviders(),
    getHost: providerId => baseRegistry.getHost(providerId),
    getHostForAccount: async (accountId, providerId) => {
      const scoped = await getRegistryForAccount(accountId)
      return scoped.getHost(providerId)
    },
    hasProvider: providerId => baseRegistry.hasProvider(providerId),
    findBoundProvider: async (scope, cwd) => {
      const scoped = await getRegistryForAccount(scope.accountId)
      return scoped.findBoundProvider(scope, cwd)
    },
    close: async () => {
      await baseRegistry.close()
      await Promise.all([...accountRegistries.values()].map(entry => entry.registry.close()))
      accountRegistries.clear()
    },
  }

  return {
    localExecution: { registry },
    dispose: () => registry.close(),
  }
}
