/**
 * 仅服务团队资产的文件边界：native选择 → 无链接有界读取/身份复核 → 固定文件表；
 * main计算私有目录 → 临时文件/目录 → 复核登录代次 → 原子登记。不接页面提供的磁盘路径。
 */
import { constants } from "node:fs"
import { lstat, open, mkdir, rename, rm, readdir } from "node:fs/promises"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { assetSha256, canonicalAssetJson } from "@workbench/collaboration-client"
import type { SkillBundle, SkillFile } from "@workbench/collaboration-client/types"

const noFollow = constants.O_NOFOLLOW ?? 0
export class AssetFileError extends Error {}
const same = (a: { dev: number; ino: number }, b: { dev: number; ino: number }) =>
  a.dev === b.dev && a.ino === b.ino
/** 只读取普通无链接文件，打开/读取后复核身份与内容变化，超限不先整体读进内存。 */
export async function readAssetFile(path: string, limit: number): Promise<Buffer> {
  const before = await lstat(path)
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > limit)
    throw new AssetFileError("所选文件须为无链接的有界普通文件。")
  const handle = await open(path, constants.O_RDONLY | noFollow)
  try {
    const info = await handle.stat()
    if (!same(before, info) || info.nlink !== 1 || !info.isFile() || info.size > limit)
      throw new AssetFileError("所选文件已被替换，请重新选择。")
    const bytes = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const r = await handle.read(bytes, offset, bytes.length - offset, null)
      if (!r.bytesRead) break
      offset += r.bytesRead
    }
    const after = await lstat(path),
      finished = await handle.stat()
    if (
      offset !== info.size ||
      !same(info, after) ||
      after.isSymbolicLink() ||
      after.nlink !== 1 ||
      finished.size !== info.size ||
      finished.mtimeMs !== info.mtimeMs
    )
      throw new AssetFileError("读取期间文件已变化，请重新选择。")
    return bytes.subarray(0, offset)
  } finally {
    await handle.close()
  }
}
export const decodeAssetText = (bytes: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true }).decode(bytes)
/** 逐级检查本卡拥有的缓存目录；相对段只由main的账号/UUID和内部固定名组成。 */
export async function assetDirectory(root: string, segments: readonly string[]): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 })
  let path = root
  for (const segment of ["", ...segments]) {
    if (segment) {
      if (segment.includes("/") || segment.includes("\\") || segment === ".." || segment === ".")
        throw new AssetFileError("缓存目录无效。")
      path = join(path, segment)
      await mkdir(path, { mode: 0o700 }).catch((e) => {
        if (e.code !== "EEXIST") throw e
      })
    }
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new AssetFileError("团队资产缓存目录不安全，未继续操作。")
  }
  return path
}
/** 只读核对目录链，不因检查一个缺失版本而创建半成品目录。 */
export async function checkAssetDirectory(
  root: string,
  segments: readonly string[],
): Promise<string> {
  let path = root
  for (const segment of ["", ...segments]) {
    if (segment) {
      if (segment.includes("/") || segment.includes("\\") || [".", ".."].includes(segment))
        throw new AssetFileError("缓存目录无效。")
      path = join(path, segment)
    }
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new AssetFileError("团队资产缓存目录不安全。")
  }
  return path
}
/** 写入前后的身份检查由调用方传入；失败清临时文件，绝不覆盖用户全局配置。 */
export async function atomicAssetFile(
  path: string,
  bytes: Uint8Array,
  current: () => void,
): Promise<void> {
  const temp = path + "." + randomUUID() + ".tmp"
  try {
    current()
    const h = await open(temp, "wx", 0o600)
    try {
      await h.writeFile(bytes)
      await h.sync()
    } finally {
      await h.close()
    }
    current()
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}
/** 遍历仅在显式选择的根内，目录/文件前后身份一致后返回固定原文，不跟随任何链接。 */
export async function snapshotSkill(root: string): Promise<SkillBundle> {
  const files: SkillFile[] = []
  let total = 0
  async function walk(path: string, relative: string, depth: number): Promise<void> {
    const before = await lstat(path)
    if (!before.isDirectory() || before.isSymbolicLink() || depth > 6)
      throw new AssetFileError("技能目录包含链接、特殊目录或层级过深。")
    const entries = await readdir(path)
    if (entries.length > 128)
      throw new AssetFileError("技能目录文件过多，请移除依赖目录或生成文件。")
    for (const name of entries.sort()) {
      const target = join(path, name),
        rel = relative ? relative + "/" + name : name,
        info = await lstat(target)
      if (info.isSymbolicLink()) throw new AssetFileError("技能包不允许符号链接。")
      if (info.isDirectory()) await walk(target, rel, depth + 1)
      else {
        if (files.length >= 64) throw new AssetFileError("技能包最多64个文本文件。")
        const bytes = await readAssetFile(target, 128 * 1024)
        total += bytes.length
        if (total > 512 * 1024) throw new AssetFileError("技能包正文合计最多512 KiB。")
        const text = decodeAssetText(bytes)
        files.push({ path: rel, text, sha256: assetSha256(text) })
      }
    }
    const after = await lstat(path)
    if (!same(before, after) || after.isSymbolicLink() || before.mtimeMs !== after.mtimeMs)
      throw new AssetFileError("选择期间技能目录已变化，请重新选择。")
  }
  await walk(root, "", 1)
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { files, sha256: assetSha256(canonicalAssetJson(files)) }
}
