/** 独占 SQLite 的工作线程；主进程只发来源投影及查询，不在 Electron 窗口线程执行同步 SQL。 */
import { parentPort, workerData } from "node:worker_threads"
import type { IndexCommand, IndexReply } from "./index-model.js"
import { SearchIndexStore } from "./index-store.js"

const data: { databasePath: string; budget?: number } = workerData
const store = new SearchIndexStore(data.databasePath, data.budget)
if (!parentPort) throw new Error("搜索索引必须在独立线程中运行。")
const port = parentPort
port.on("message", ({ id, command }: { id: number; command: IndexCommand }) => {
  let reply: IndexReply
  try {
    const value = command.kind === "replace" ? store.replace(command.value)
      : command.kind === "remove" ? store.remove(command.sourceId)
        : command.kind === "query" ? store.query(command.value)
          : command.kind === "reset" ? store.reset()
            : command.kind === "status" ? store.status() : (store.close(), null)
    reply = { id, ok: true, value }
  } catch { reply = { id, ok: false, message: "本机索引操作失败，可尝试重建索引。" } }
  port.postMessage(reply)
  if (command.kind === "close") port.close()
})
