/**
 * 桌面主进程打包态运行时配置与资源定位辅助。
 *
 * 【功能定义】
 * 1. 读取构建期随安装包下发的 `workbench-config.json`，配合环境变量 `WORKBENCH_SERVICE_ORIGIN`
 *    按优先级确定协作服务端地址，避免把企业内网地址硬编码进源码。
 * 2. 将 `import.meta.url` 解析出的 Worker 脚本 URL 在 `.asar` 打包态下自动映射到 `.asar.unpacked`，
 *    保证 Node `worker_threads` 可以从真实磁盘路径加载 SQLite 搜索索引线程。
 */
import { existsSync, readFileSync } from "node:fs"
import { join, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

export function normalizeHttpServiceOrigin(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim().replace(/\/+$/, "")
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined
    return trimmed
  } catch {
    return undefined
  }
}

/**
 * 解析桌面端协作服务端地址。
 * 优先级：启动环境变量 `WORKBENCH_SERVICE_ORIGIN` → 安装包 `resources/workbench-config.json` → `undefined`。
 */
export function resolveDesktopServiceOrigin(
  env: Readonly<Record<string, string | undefined>> = process.env,
  resourcesPath: string | undefined = (process as { resourcesPath?: string }).resourcesPath,
): string | undefined {
  const fromEnv = normalizeHttpServiceOrigin(env.WORKBENCH_SERVICE_ORIGIN)
  if (fromEnv) return fromEnv

  const baseDir = resourcesPath?.trim()
  if (!baseDir) return undefined
  const configPath = join(baseDir, "workbench-config.json")
  if (!existsSync(configPath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { serviceOrigin?: unknown }
    return normalizeHttpServiceOrigin(parsed?.serviceOrigin)
  } catch {
    return undefined
  }
}

/**
 * 将相对 Worker 脚本路径解析为可被 `worker_threads.Worker` 直接加载的真实文件 URL。
 * Electron 默认将应用打入 `app.asar`，当目标路径位于 `.asar` 内且存在对应的 `.asar.unpacked` 文件时自动重定向。
 */
export function resolvePackagedWorkerUrl(relativePath: string, baseMetaUrl: string): URL {
  const target = new URL(relativePath, baseMetaUrl)
  if (target.protocol !== "file:") return target

  const filePath = fileURLToPath(target)
  const asarToken = `.asar${sep}`
  const idx = filePath.lastIndexOf(asarToken)
  if (idx === -1) return target

  const unpackedPath = `${filePath.slice(0, idx)}.asar.unpacked${filePath.slice(idx + ".asar".length)}`
  if (existsSync(unpackedPath)) {
    return pathToFileURL(unpackedPath)
  }
  return target
}
