import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createLocalFsBrowser } from "../src/index.js"

test("createLocalFsBrowser 按目录先行排序，支持 directories/all 两种模式并拒绝无效路径", async () => {
  const root = await mkdtemp(join(tmpdir(), "local-core-fs-browser-"))
  try {
    await mkdir(join(root, "b-dir"))
    await mkdir(join(root, "a-dir"))
    await writeFile(join(root, "note.txt"), "hello", "utf8")

    const browser = createLocalFsBrowser({ defaultRoots: [root] })
    const dirsOnly = await browser.list(undefined, "directories")
    assert.equal(dirsOnly.ok, true)
    if (dirsOnly.ok) {
      assert.deepEqual(dirsOnly.value.entries.map(item => item.name), ["a-dir", "b-dir"])
      assert.equal(dirsOnly.value.entries.every(item => item.kind === "directory"), true)
    }

    const allEntries = await browser.list(root, "all")
    assert.equal(allEntries.ok, true)
    if (allEntries.ok) {
      assert.deepEqual(allEntries.value.entries.map(item => `${item.kind}:${item.name}`), [
        "directory:a-dir",
        "directory:b-dir",
        "file:note.txt",
      ])
    }

    const invalid = await browser.list("relative/path", "directories")
    assert.equal(invalid.ok, false)
    if (!invalid.ok) assert.equal(invalid.error.code, "PROJECT_PATH_INVALID")

    // 验证符号链接目录/文件正常可见，悬空链接安全跳过
    const externalDir = await mkdtemp(join(tmpdir(), "local-core-fs-ext-"))
    try {
      await mkdir(join(externalDir, "linked-target"))
      await writeFile(join(externalDir, "linked-file.txt"), "linked", "utf8")
      await symlink(join(externalDir, "linked-target"), join(root, "sym-dir"))
      await symlink(join(externalDir, "linked-file.txt"), join(root, "sym-file.txt"))
      await symlink(join(externalDir, "missing-target"), join(root, "dangling-sym"))

      const dirsWithSym = await browser.list(root, "directories")
      assert.equal(dirsWithSym.ok, true)
      if (dirsWithSym.ok) {
        assert.deepEqual(dirsWithSym.value.entries.map(item => item.name), ["a-dir", "b-dir", "sym-dir"])
      }
      const allWithSym = await browser.list(root, "all")
      assert.equal(allWithSym.ok, true)
      if (allWithSym.ok) {
        assert.equal(allWithSym.value.entries.some(item => item.name === "sym-file.txt" && item.kind === "file"), true)
        assert.equal(allWithSym.value.entries.some(item => item.name === "dangling-sym"), false)
      }
    } finally {
      await rm(externalDir, { recursive: true, force: true })
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
