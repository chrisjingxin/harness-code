/**
 * 【功能定义】本机授权目录只读端口与 Web 端目录浏览器端口契约。
 * 【协作边界】纯 TypeScript 类型契约，零 Node/Electron 依赖。
 */
import type { LocalResult } from "./result.js"
import type { ProjectReadAction, ProjectReadResponse } from "./project-read.js"

export type LocalDirectoryBinding = { conversationKey: string; directoryPath: string }

/** 本机授权目录只读端口：由前端提交已选目录路径，后端校验防逃逸后绑定读取。 */
export interface LocalDirectoryHost {
  bindDirectory(
    workspaceId: string | null,
    projectId: string | null,
    conversationKey: string,
    directoryPath: string,
  ): Promise<LocalResult<{ directoryPath: string; isGitRepository: boolean }>>
  readDirectory(
    workspaceId: string | null,
    projectId: string | null,
    conversationKey: string,
    action: ProjectReadAction,
  ): Promise<LocalResult<ProjectReadResponse>>
}

export interface FsBrowseEntry {
  readonly path: string
  readonly name: string
  readonly kind: "directory" | "file"
}

export interface FsBrowseResult {
  readonly currentPath: string
  readonly parentPath: string | null
  readonly roots: readonly string[]
  readonly entries: readonly FsBrowseEntry[]
}

/** Web 端原生目录/文件选择器替代端口：受限于已登录状态列举本机常见入口与目录内容。 */
export interface LocalFsBrowserHost {
  list(path?: string, mode?: "directories" | "all"): Promise<LocalResult<FsBrowseResult>>
}
