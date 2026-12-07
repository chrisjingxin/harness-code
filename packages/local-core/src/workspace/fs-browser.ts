/**
 * 【功能定义】Web 端受限本机文件系统目录/文件浏览服务，作为浏览器无原生对话框时的安全替代。
 * 【协作边界】仅在用户已认证后经服务端调用，过滤不可读项与控制字符，按目录先行排序。
 */
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { lstat, readdir, realpath, stat } from "node:fs/promises"
import type { FsBrowseEntry, FsBrowseResult, LocalFsBrowserHost, LocalResult } from "../contracts/index.js"
import { localError, localOk } from "../contracts/index.js"

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/
const MAX_FS_ENTRIES = 500

export function createLocalFsBrowser(options?: {
  readonly defaultRoots?: readonly string[]
}): LocalFsBrowserHost {
  const resolveRoots = (): string[] => {
    if (options?.defaultRoots?.length) {
      return [...new Set(options.defaultRoots.map(p => resolve(p)))]
    }
    const home = homedir()
    const candidates = [process.cwd(), home]
    if (process.platform === "win32") {
      candidates.push("C:\\")
    } else {
      candidates.push("/")
    }
    return [...new Set(candidates.map(p => resolve(p)))]
  }

  return {
    async list(rawPath?: string, mode: "directories" | "all" = "directories"): Promise<LocalResult<FsBrowseResult>> {
      const roots = resolveRoots()
      const requested = rawPath?.trim()
      let targetPath = requested || roots[0] || homedir()

      if (CONTROL_CHAR_PATTERN.test(targetPath) || !isAbsolute(targetPath)) {
        return localError("PROJECT_PATH_INVALID", "目录路径必须是有效的绝对路径。")
      }

      try {
        targetPath = await realpath(targetPath)
        const info = await lstat(targetPath)
        if (!info.isDirectory()) {
          return localError("PROJECT_PATH_INVALID", "目标路径不是有效目录。")
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (code === "EACCES" || code === "EPERM") {
          return localError("PROJECT_FILE_DENIED", "没有权限访问该目录。")
        }
        return localError("PROJECT_FILE_NOT_FOUND", "目录不存在或无法访问。")
      }

      try {
        const dirents = await readdir(targetPath, { withFileTypes: true })
        const entries: FsBrowseEntry[] = []
        for (const item of dirents) {
          if (item.name === "." || item.name === ".." || CONTROL_CHAR_PATTERN.test(item.name)) continue
          let kind: "directory" | "file" | null = null
          if (item.isDirectory()) {
            kind = "directory"
          } else if (item.isFile()) {
            kind = "file"
          } else if (item.isSymbolicLink()) {
            try {
              const resolved = await stat(join(targetPath, item.name))
              if (resolved.isDirectory()) kind = "directory"
              else if (resolved.isFile()) kind = "file"
            } catch {
              continue
            }
          }
          if (!kind) continue
          if (mode === "directories" && kind !== "directory") continue
          entries.push({
            path: join(targetPath, item.name),
            name: item.name,
            kind,
          })
          if (entries.length >= MAX_FS_ENTRIES) break
        }
        entries.sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1
          return a.name.localeCompare(b.name)
        })
        const parent = dirname(targetPath)
        return localOk({
          currentPath: targetPath,
          parentPath: parent !== targetPath ? parent : null,
          roots,
          entries,
        })
      } catch {
        return localError("PROJECT_FILE_DENIED", "无法读取该目录内容。")
      }
    },
  }
}
