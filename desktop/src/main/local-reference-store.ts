/**
 * 本机固定材料的原子文件存储，由 LocalConversationStore 同账号目录委托。
 * 重读来源/权限及版本 → 校验原文选区/64 KiB → 固定哈希/字节 → 原子落盘。
 * 不从搜索缓存拼正文，不建第二个引用宿主；搜索重建不影响这里的事实文件。
 */
import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { isLocalSearchLocator, type LocalFixedMaterial, type LocalReferenceInput, type LocalSearchLocator } from "../shared/search-host.js"
import { readMemoryBytes, replaceMemoryBytes } from "./workbench-context/memory-files.js"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const hash = (text: string) => createHash("sha256").update(text).digest("hex")
/** 来源 loader 持有现有存储与当前身份，不接受 renderer 提供的正文或路径。 */
export interface LocalReferenceSource {
  resolve(locator: LocalSearchLocator): Promise<{ readonly title: string; readonly text: string; readonly revision: string } | null>
  available(locator: LocalSearchLocator): Promise<boolean>
  current(): boolean
}
export class LocalReferenceError extends Error {}
export class LocalReferenceStore {
  private readonly directory: string
  private tail: Promise<void> = Promise.resolve()
  constructor(private readonly accountDirectory: string, private readonly source: LocalReferenceSource) { this.directory = join(accountDirectory, "references") }
  private assertCurrent(): void { if (!this.source.current()) throw new LocalReferenceError("本机身份已变化，请重新读取材料。") }
  private async prepare(): Promise<void> {
    for (const path of [this.accountDirectory, this.directory]) {
      await mkdir(path, { recursive: true, mode: 0o700 })
      const info = await lstat(path)
      if (!info.isDirectory() || info.isSymbolicLink()) throw new LocalReferenceError("本机材料目录不可用。")
    }
  }
  private serialized<T>(action: () => Promise<T>): Promise<T> {
    const current = this.tail.then(action); this.tail = current.then(() => {}, () => {}); return current
  }
  /** 超限或旧版本均拒绝，不静默截断用户确认的片段。range 相对整条来源原文。 */
  create(input: LocalReferenceInput): Promise<LocalFixedMaterial> {
    return this.serialized(async () => {
      this.assertCurrent()
      if (!isLocalSearchLocator(input.locator)) throw new LocalReferenceError("本机材料定位无效。")
      if (!await this.source.available(input.locator)) throw new LocalReferenceError("来源已不可读取，请重新选择材料。")
      const original = await this.source.resolve(input.locator)
      this.assertCurrent()
      if (!original || original.revision !== input.locator.sourceRevision) throw new LocalReferenceError("来源内容已变化，请重新选择片段。")
      const range = input.range ?? { start: 0, end: original.text.length }
      if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.end <= range.start || range.end > original.text.length)
        throw new LocalReferenceError("请选择有效的原文片段。")
      // 不允许选区从 UTF-16 代理对中间切开；持久材料应与用户看到的原文一致。
      for (const offset of [range.start, range.end]) if (offset > 0 && offset < original.text.length && /[\uD800-\uDBFF]/u.test(original.text[offset - 1]!) && /[\uDC00-\uDFFF]/u.test(original.text[offset]!))
        throw new LocalReferenceError("片段边界截断了字符，请重新选择。")
      const text = original.text.slice(range.start, range.end)
      if (Buffer.byteLength(text, "utf8") > 64 * 1024) throw new LocalReferenceError("本机固定材料超过 64 KiB，请缩小片段。")
      const referenceId = `local:${randomUUID()}`
      const material: LocalFixedMaterial = { referenceId, title: original.title, locator: structuredClone(input.locator), text, sha256: hash(text), createdAtMs: Date.now() }
      await this.prepare()
      await replaceMemoryBytes(join(this.directory, referenceId.slice(6) + ".json"), Buffer.from(JSON.stringify(material)), async () => {
        this.assertCurrent()
        if (!await this.source.available(input.locator)) throw new LocalReferenceError("来源已不可读取，请重新选择材料。")
        const current = await this.source.resolve(input.locator)
        this.assertCurrent()
        if (!current || current.revision !== original.revision) throw new LocalReferenceError("来源内容已变化，请重新选择片段。")
      })
      this.assertCurrent()
      return material
    })
  }
  /** 固定字节不回退成最新原文；读取仍要求来源存在及当前权限。 */
  async read(referenceId: string): Promise<LocalFixedMaterial | null> {
    this.assertCurrent()
    if (!referenceId.startsWith("local:") || !UUID.test(referenceId.slice(6))) throw new LocalReferenceError("本机引用标识无效。")
    const bytes = await readMemoryBytes(join(this.directory, referenceId.slice(6) + ".json"))
    this.assertCurrent()
    if (!bytes) return null
    let value: unknown
    try { value = JSON.parse(bytes.toString("utf8")) } catch { throw new LocalReferenceError("本机材料损坏，未使用其他正文替代。") }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new LocalReferenceError("本机材料格式无效。")
    const material = value as Partial<LocalFixedMaterial>
    if (material.referenceId !== referenceId || typeof material.title !== "string" || !isLocalSearchLocator(material.locator)
      || typeof material.text !== "string" || Buffer.byteLength(material.text, "utf8") > 64 * 1024 || material.sha256 !== hash(material.text)
      || !Number.isSafeInteger(material.createdAtMs) || Number(material.createdAtMs) < 0) throw new LocalReferenceError("本机材料校验失败。")
    // 源版本后来变化不改固定字节；resolve 在读取端只负责当前存在性/权限，不要求旧版本仍可搜索。
    if (!await this.source.available(material.locator)) return null
    this.assertCurrent()
    return material as LocalFixedMaterial
  }
  /** 删除来源会话同时清理其固定正文，不删除其他材料或派生索引以外的文件。 */
  removeConversation(conversationId: string): Promise<void> {
    return this.serialized(async () => {
      this.assertCurrent()
      if (!UUID.test(conversationId)) throw new LocalReferenceError("会话标识无效。")
      let files: string[]
      try { files = await readdir(this.directory) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error }
      for (const file of files) {
        if (!file.endsWith(".json") || !UUID.test(file.slice(0, -5))) continue
        const bytes = await readMemoryBytes(join(this.directory, file))
        if (!bytes) continue
        const material: unknown = JSON.parse(bytes.toString("utf8"))
        if (material && typeof material === "object" && "locator" in material && isLocalSearchLocator(material.locator)
          && material.locator.kind === "local_message" && material.locator.conversationId === conversationId) {
          this.assertCurrent(); await rm(join(this.directory, file), { force: true })
        }
      }
    })
  }
}
