import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { acquireDataDirLock } from "../src/index.js"

test("acquireDataDirLock 支持自动清理陈旧 PID 锁并在释放后可重入", async () => {
  const dir = await mkdtemp(join(tmpdir(), "local-core-lock-"))
  try {
    // 写入不可能存活的高位 PID 模拟上次异常退出残留的陈旧锁
    await writeFile(join(dir, ".workbench.lock"), JSON.stringify({ pid: 99999999, owner: "stale" }), "utf8")
    const lock1 = await acquireDataDirLock(dir, "web")
    await assert.rejects(
      () => acquireDataDirLock(dir, "web-duplicate"),
      /已被运行中的进程占用/,
    )
    await lock1.release()

    const lock2 = await acquireDataDirLock(dir, "desktop")
    // 外来锁文件覆盖后，release() 不应误删 lockId 不匹配的锁文件
    await writeFile(lock2.lockPath, JSON.stringify({ pid: process.pid, lockId: "foreign-lock", owner: "other" }), "utf8")
    await lock2.release()
    assert.equal((await readFile(lock2.lockPath, "utf8")).includes("foreign-lock"), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
