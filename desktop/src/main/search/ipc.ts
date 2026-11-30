/** 搜索 IPC 边界：原窗口来源校验 → 封闭参数校验 → 同账号服务；仅通知状态，不推正文。 */
import type { IpcMain, IpcMainInvokeEvent } from "electron"
import { identityError } from "@workbench/collaboration-client"
import type { DesktopSearchRequest, SearchHost } from "../../shared/search-host.js"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const kinds = ["local_message", "shared_message", "local_memory", "knowledge", "task"]
/** renderer 不得注入身份、文件路径或原始缓存正文。 */
export function isDesktopSearchRequest(value: unknown): value is DesktopSearchRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const input = value as Record<string, unknown>
  if (Object.keys(input).some(key => !["query", "workspaceId", "projectId", "types", "after"].includes(key)) || typeof input.query !== "string" || input.query.length > 2048) return false
  for (const key of ["workspaceId", "projectId"]) if (input[key] !== undefined && (typeof input[key] !== "string" || !UUID.test(input[key]))) return false
  if (input.projectId && !input.workspaceId) return false
  if (input.types !== undefined && (!Array.isArray(input.types) || input.types.length < 1 || input.types.length > 5 || input.types.some(kind => !kinds.includes(kind)) || new Set(input.types).size !== input.types.length)) return false
  if (input.after !== undefined) {
    if (!input.after || typeof input.after !== "object" || Array.isArray(input.after)) return false
    const after = input.after as Record<string, unknown>
    if (Object.keys(after).some(key => !["source", "cursor"].includes(key)) || typeof after.source !== "string" || !kinds.includes(after.source)
      || typeof after.cursor !== "string" || !after.cursor || after.cursor.length > 16384) return false
  }
  return true
}
/** 现有主进程装配提供 trusted 和窗口通知；调用方负责账号切换时先解绑再关闭旧服务。 */
export function bindSearchIpc(ipc: IpcMain, host: SearchHost, trusted: (event: IpcMainInvokeEvent) => boolean,
  changed: Parameters<SearchHost["onChanged"]>[0]): () => void {
  ipc.handle("workbench:search:query", async (event, ...args: unknown[]) => {
    if (!trusted(event)) return identityError("REQUEST_SOURCE_REJECTED", "请求来源不允许。")
    if (args.length !== 1 || !isDesktopSearchRequest(args[0])) return identityError("INVALID_REQUEST", "搜索参数无效。")
    return host.query(args[0])
  })
  ipc.handle("workbench:search:rebuild", async (event, ...args: unknown[]) => {
    if (!trusted(event)) return identityError("REQUEST_SOURCE_REJECTED", "请求来源不允许。")
    if (args.length) return identityError("INVALID_REQUEST", "重建参数无效。")
    return host.rebuildLocalIndex()
  })
  const unsubscribe = host.onChanged(changed)
  return () => { unsubscribe(); ipc.removeHandler("workbench:search:query"); ipc.removeHandler("workbench:search:rebuild") }
}
