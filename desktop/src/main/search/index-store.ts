/**
 * 可重建的本机搜索索引，仅由 worker 持有 SQLite 连接。
 * 来源整份投影 → 同事务替换文档/FTS → 字面词候选 → 原文核对 → 稳定分页。
 * 不读取会话事实文件或网络；版本及权限的最后核对由主进程来源 reader 完成。
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { createHash } from "node:crypto"
import type { IndexDocument, IndexHit, IndexPage, IndexQuery, IndexReplacement, IndexStatus } from "./index-model.js"
import { normalizeSearchText, searchExcerpt, searchTerms } from "./text.js"

type Row = Record<string, string | number | bigint | null | Uint8Array>
const VERSION = 1
const DEFAULT_BUDGET = 256 * 1024 * 1024
const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

/** 每账号一个实例；path 必须由主进程生成，不能来自 renderer。 */
export class SearchIndexStore {
  private readonly db: DatabaseSync
  constructor(path: string, budget = DEFAULT_BUDGET) {
    this.db = new DatabaseSync(path)
    // 单连接使用回滚日志，数据库至多占预算的一半，给最坏事务日志和头部留空间。
    const pages = Math.floor((budget - 2 * 1024 * 1024) / 2 / 4096)
    if (pages < 128) { this.db.close(); throw new Error("搜索索引预算过小。") }
    this.db.exec(`PRAGMA page_size=4096; PRAGMA journal_mode=TRUNCATE; PRAGMA max_page_count=${pages};`)
    const version = Number(this.db.prepare("PRAGMA user_version").get()?.user_version)
    if (version !== VERSION) this.db.exec("DROP TABLE IF EXISTS terms; DROP TABLE IF EXISTS documents; DROP TABLE IF EXISTS sources; DROP TABLE IF EXISTS metadata;")
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY, revision TEXT NOT NULL, touched INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS documents(
        key TEXT PRIMARY KEY, source_id TEXT NOT NULL, kind TEXT NOT NULL, workspace_id TEXT, project_id TEXT,
        conversation_id TEXT, title TEXT NOT NULL, text TEXT NOT NULL, norm_title TEXT NOT NULL, norm_text TEXT NOT NULL,
        revision TEXT NOT NULL, updated INTEGER NOT NULL, trimmed INTEGER NOT NULL, locator TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS source_documents ON documents(source_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS terms USING fts5(norm_title, norm_text, tokenize='trigram');
      CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value INTEGER NOT NULL);
      INSERT OR IGNORE INTO metadata VALUES('incomplete',0);
      PRAGMA user_version=${VERSION};
    `)
  }

  private transaction(action: () => void): void {
    this.db.exec("BEGIN IMMEDIATE")
    try { action(); this.db.exec("COMMIT") } catch (error) { this.db.exec("ROLLBACK"); throw error }
  }
  private removeRows(sourceId: string): void {
    this.db.prepare("DELETE FROM terms WHERE rowid IN (SELECT rowid FROM documents WHERE source_id=?)").run(sourceId)
    this.db.prepare("DELETE FROM documents WHERE source_id=?").run(sourceId)
    this.db.prepare("DELETE FROM sources WHERE id=?").run(sourceId)
  }
  private incomplete(): void { this.db.exec("UPDATE metadata SET value=1 WHERE key='incomplete'") }

  /** 已成功保存的来源整份替换；预算不足只淘汰派生数据，不影响事实存储。 */
  replace(value: IndexReplacement): IndexStatus {
    if (value.documents.some(doc => doc.sourceId !== value.sourceId || doc.revision !== value.revision)) throw new Error("来源版本不一致，未更新索引。")
    const write = () => this.transaction(() => {
      this.removeRows(value.sourceId)
      this.db.prepare("INSERT INTO sources VALUES(?,?,?)").run(value.sourceId, value.revision, Date.now())
      const document = this.db.prepare("INSERT INTO documents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      const terms = this.db.prepare("INSERT INTO terms(rowid,norm_title,norm_text) VALUES(?,?,?)")
      for (const doc of value.documents) {
        const title = normalizeSearchText(doc.title), text = normalizeSearchText(doc.text)
        const row = document.run(doc.key, doc.sourceId, doc.kind, doc.workspaceId, doc.projectId, doc.conversationId,
          doc.title, doc.text, title, text, doc.revision, doc.updatedAtMs, Number(doc.historyTrimmed), JSON.stringify(doc.locator))
        terms.run(row.lastInsertRowid, title, text)
      }
    })
    for (;;) {
      try { write(); return this.status() } catch (error) {
        if (!(error instanceof Error) || !/database or disk is full/i.test(error.message)) throw error
        // 先共享缓存，再最久未用的来源。无可清来源时跳过本来源并明确报告覆盖不足。
        const oldest = this.db.prepare(`SELECT s.id FROM sources s LEFT JOIN documents d ON d.source_id=s.id
          WHERE s.id<>? GROUP BY s.id ORDER BY MAX(CASE WHEN d.kind='cached_message' THEN 0 ELSE 1 END),s.touched,s.id LIMIT 1`).get(value.sourceId)
        this.transaction(() => { this.incomplete(); this.removeRows(oldest ? String(oldest.id) : value.sourceId) })
        if (!oldest) return this.status()
      }
    }
  }

  remove(sourceId: string): IndexStatus { this.transaction(() => this.removeRows(sourceId)); return this.status() }
  reset(): IndexStatus {
    this.transaction(() => this.db.exec("DELETE FROM terms; DELETE FROM documents; DELETE FROM sources; UPDATE metadata SET value=0;"))
    return this.status()
  }
  status(): IndexStatus {
    return { documents: Number(this.db.prepare("SELECT COUNT(*) AS n FROM documents").get()!.n),
      sources: Number(this.db.prepare("SELECT COUNT(*) AS n FROM sources").get()!.n),
      incomplete: this.db.prepare("SELECT value FROM metadata WHERE key='incomplete'").get()!.value === 1 }
  }

  /** 每词按字面 AND；FTS 只缩小长词候选，最终用规范化子串核对，包括短中文和标点。 */
  query(input: IndexQuery): IndexPage {
    const words = searchTerms(input.query)
    if (!words.length) return { items: [], nextAfter: null, incomplete: this.status().incomplete }
    const conditions: string[] = [], args: SQLInputValue[] = []
    const long = words.filter(word => [...word].length >= 3)
    if (long.length) {
      conditions.push("d.rowid IN (SELECT rowid FROM terms WHERE terms MATCH ?)")
      args.push(long.map(word => `"${word.replaceAll('"', '""')}"`).join(" AND "))
    }
    for (const word of words) { conditions.push("(instr(d.norm_title,?)>0 OR instr(d.norm_text,?)>0)"); args.push(word, word) }
    if (input.kinds) {
      if (!input.kinds.length) return { items: [], nextAfter: null, incomplete: this.status().incomplete }
      conditions.push(`d.kind IN (${input.kinds.map(() => "?").join(",")})`); args.push(...input.kinds)
    }
    if (input.workspaceId) { conditions.push("d.workspace_id=?"); args.push(input.workspaceId) }
    if (input.projectId) { conditions.push("d.project_id=?"); args.push(input.projectId) }
    const normalized = normalizeSearchText(input.query.trim())
    const titleAll = words.map(() => "instr(d.norm_title,?)>0").join(" AND ")
    const tier = `CASE WHEN d.norm_title=? OR d.conversation_id=? THEN 0 WHEN ${titleAll} THEN 1 ELSE 2 END`
    const signature = fingerprint({ words, kinds: input.kinds, workspaceId: input.workspaceId, projectId: input.projectId })
    let after: { tier: number; updated: number; key: string } | undefined
    if (input.after) {
      try {
        const cursor: unknown = JSON.parse(Buffer.from(input.after, "base64url").toString("utf8"))
        if (!cursor || typeof cursor !== "object" || !("signature" in cursor) || cursor.signature !== signature
          || !("tier" in cursor) || !Number.isInteger(cursor.tier) || !("updated" in cursor) || typeof cursor.updated !== "number"
          || !("key" in cursor) || typeof cursor.key !== "string") throw new Error()
        after = { tier: Number(cursor.tier), updated: cursor.updated, key: cursor.key }
      } catch { throw new Error("搜索游标已失效，请重新查询。") }
    }
    let sql = `SELECT * FROM (SELECT d.*,${tier} AS tier FROM documents d WHERE ${conditions.join(" AND ")})`
    const parameters: SQLInputValue[] = [normalized, normalized, ...words, ...args]
    if (after) {
      sql += " WHERE tier>? OR (tier=? AND updated<?) OR (tier=? AND updated=? AND key>?)"
      parameters.push(after.tier, after.tier, after.updated, after.tier, after.updated, after.key)
    }
    const limit = Math.max(1, Math.min(100, Math.trunc(input.limit ?? 20)))
    sql += " ORDER BY tier,updated DESC,key LIMIT ?"; parameters.push(limit + 1)
    const rows = this.db.prepare(sql).all(...parameters) as Row[]
    const page = rows.slice(0, limit)
    const items: IndexHit[] = page.map(row => {
      const doc: IndexDocument = { key: String(row.key), sourceId: String(row.source_id), kind: row.kind as IndexDocument["kind"],
        workspaceId: row.workspace_id as string | null, projectId: row.project_id as string | null,
        conversationId: row.conversation_id as string | null, title: String(row.title), text: String(row.text),
        revision: String(row.revision), updatedAtMs: Number(row.updated), historyTrimmed: row.trimmed === 1,
        locator: JSON.parse(String(row.locator)) as IndexDocument["locator"] }
      const { text, ...metadata } = doc
      return { ...metadata, ...searchExcerpt(text || doc.title, words), tier: Number(row.tier) }
    })
    for (const source of new Set(items.map(item => item.sourceId))) this.db.prepare("UPDATE sources SET touched=? WHERE id=?").run(Date.now(), source)
    const last = page.at(-1)
    return { items, nextAfter: rows.length > limit && last ? Buffer.from(JSON.stringify({ signature,
      tier: Number(last.tier), updated: Number(last.updated), key: String(last.key) })).toString("base64url") : null,
      incomplete: this.status().incomplete }
  }
  close(): void { this.db.close() }
}
