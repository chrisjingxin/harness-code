/** worker 生命周期：一个账号实例 → 请求关联 → 错误统一终结 → 换账号立即关闭，不复用旧结果。 */
import { Worker } from "node:worker_threads"
import type { IndexCommand, IndexPage, IndexQuery, IndexReplacement, IndexReply, IndexStatus } from "./index-model.js"

/** workerUrl 由产品构建装配；可注入隔离检查输出，不接收 renderer 路径。 */
export class SearchIndexClient {
  private readonly worker: Worker
  private serial = 0
  private stopped = false
  private readonly pending = new Map<number, { resolve: (value: IndexPage | IndexStatus | null) => void; reject: (error: Error) => void }>()
  constructor(databasePath: string, workerUrl: URL, budget?: number) {
    this.worker = new Worker(workerUrl, { workerData: { databasePath, budget } })
    this.worker.on("message", (reply: IndexReply) => {
      const task = this.pending.get(reply.id)
      if (!task) return
      this.pending.delete(reply.id)
      if (reply.ok) task.resolve(reply.value)
      else task.reject(new Error(reply.message))
    })
    this.worker.on("error", () => this.fail())
    this.worker.on("exit", () => this.fail())
  }
  private fail(): void {
    this.stopped = true
    for (const task of this.pending.values()) task.reject(new Error("本机索引线程已关闭，请重建索引。"))
    this.pending.clear()
  }
  private send(command: IndexCommand): Promise<IndexPage | IndexStatus | null> {
    if (this.stopped) return Promise.reject(new Error("本机索引已关闭。"))
    return new Promise((resolve, reject) => {
      const id = ++this.serial
      this.pending.set(id, { resolve, reject })
      try { this.worker.postMessage({ id, command }) } catch { this.pending.delete(id); reject(new Error("本机索引请求失败。")) }
    })
  }
  async query(value: IndexQuery): Promise<IndexPage> { return await this.send({ kind: "query", value }) as IndexPage }
  async replace(value: IndexReplacement): Promise<IndexStatus> { return await this.send({ kind: "replace", value }) as IndexStatus }
  async remove(sourceId: string): Promise<IndexStatus> { return await this.send({ kind: "remove", sourceId }) as IndexStatus }
  async reset(): Promise<IndexStatus> { return await this.send({ kind: "reset" }) as IndexStatus }
  async status(): Promise<IndexStatus> { return await this.send({ kind: "status" }) as IndexStatus }
  /** 退出/换账号无需等旧查询完成；所有调用立即失效。 */
  async close(): Promise<void> { this.fail(); await this.worker.terminate() }
}
