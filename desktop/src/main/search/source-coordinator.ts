/**
 * 来源读取和 worker 替换的竞态管理。来源变化先隐藏旧版本，再异步重读；重建代次隔离旧队列。
 * 只接收主进程已有存储提供的窄回调；无身份、HTTP 客户端或磁盘扫描入口。
 */
import type { IndexHit, IndexPage, IndexQuery, IndexReplacement } from "./index-model.js"
import type { SearchIndexClient } from "./index-client.js"

export interface SearchSourceReader {
  /** null 表示事实已删除；失败由调用方显示来源不可用，不能当作空成功。 */
  read(sourceId: string): Promise<IndexReplacement | null>
  /** 返回前重核实际事实版本/访问权，不把索引中的 revision 当作授权。 */
  current(hit: IndexHit): Promise<boolean>
}

/** 一个实例绑定一个已确认账号；账号改变必须关闭实例和 worker。 */
export class SearchSourceCoordinator {
  private generation = 0
  private closed = false
  private readonly versions = new Map<string, number>()
  private readonly visible = new Map<string, string>()
  private tail: Promise<void> = Promise.resolve()
  constructor(private readonly index: SearchIndexClient, private readonly reader: SearchSourceReader) {}

  /** 在成功落盘通知到达时立即调用；同来源较旧读结果不能覆盖最新一次。 */
  changed(sourceId: string): Promise<void> {
    if (this.closed) return Promise.reject(new Error("本机搜索已关闭。"))
    const version = (this.versions.get(sourceId) ?? 0) + 1, generation = this.generation
    this.versions.set(sourceId, version); this.visible.delete(sourceId)
    const current = () => !this.closed && generation === this.generation && this.versions.get(sourceId) === version
    const operation = async () => {
      if (!current()) return
      const source = await this.reader.read(sourceId)
      if (!current()) return
      if (source) {
        if (source.sourceId !== sourceId) throw new Error("来源标识不一致，未更新索引。")
        await this.index.replace(source)
        if (current()) this.visible.set(sourceId, source.revision)
      } else await this.index.remove(sourceId)
    }
    const task = this.tail.then(operation)
    this.tail = task.catch(() => {})
    return task
  }

  /** 清空派生索引后重新读事实；期间新落盘通知排在 reset 后，不会被旧冷建覆盖。 */
  async rebuild(sourceIds: readonly string[]): Promise<void> {
    ++this.generation; this.visible.clear()
    const reset = this.tail.then(() => this.index.reset()).then(() => {})
    this.tail = reset.catch(() => {})
    await Promise.all([...new Set([...sourceIds, ...this.versions.keys()])].map(sourceId => this.changed(sourceId)))
  }

  /** 只释放仍是当前版本且本次已获权限的命中；被过滤候选继续续读，不能误报到尾。 */
  async query(input: IndexQuery, authorized: (hit: IndexHit) => boolean): Promise<IndexPage> {
    const generation = this.generation, limit = Math.max(1, Math.min(20, input.limit ?? 20))
    const items: IndexHit[] = []
    let after = input.after, incomplete = false
    for (;;) {
      const page = await this.index.query({ ...input, limit: limit - items.length, after })
      incomplete ||= page.incomplete
      for (const hit of page.items) {
        if (this.visible.get(hit.sourceId) !== hit.revision || !authorized(hit)) continue
        if (await this.reader.current(hit) && this.visible.get(hit.sourceId) === hit.revision) items.push(hit)
      }
      if (this.closed || generation !== this.generation) throw new Error("搜索身份或索引已变化，请重新查询。")
      if (!page.nextAfter || items.length >= limit) return { items, nextAfter: page.nextAfter, incomplete }
      after = page.nextAfter
    }
  }
  async close(): Promise<void> { this.closed = true; ++this.generation; this.visible.clear(); await this.index.close() }
}
