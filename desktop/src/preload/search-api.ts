/** 搜索具名桥：只转发三个受控通道，不向页面暴露 worker、SQLite 或任意 IPC。 */
import type { SearchHost } from "../shared/search-host.js"
export interface SearchIpcPort {
  invoke(channel: "workbench:search:query" | "workbench:search:rebuild", input?: unknown): Promise<unknown>
  on(channel: "workbench:search:changed", listener: (_event: unknown, value: unknown) => void): unknown
  removeListener(channel: "workbench:search:changed", listener: (_event: unknown, value: unknown) => void): unknown
}
/** 参数和返回值由主进程 IPC/schema 边界校验；此处只传纯数据，不代建身份或客户端。 */
export function createSearchHost(ipc: SearchIpcPort): SearchHost {
  return {
    query: async input => await ipc.invoke("workbench:search:query", input) as Awaited<ReturnType<SearchHost["query"]>>,
    rebuildLocalIndex: async () => await ipc.invoke("workbench:search:rebuild") as Awaited<ReturnType<SearchHost["rebuildLocalIndex"]>>,
    onChanged(listener) {
      const receive = (_event: unknown, value: unknown) => listener(value as Parameters<typeof listener>[0])
      ipc.on("workbench:search:changed", receive)
      return () => { ipc.removeListener("workbench:search:changed", receive) }
    },
  }
}
