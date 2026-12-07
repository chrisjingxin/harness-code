/**
 * 【功能定义】数据目录进程独占锁，防止 Desktop 与 Web 服务同时读写同一本地存储目录引发写覆盖。
 * 【协作边界】通过原子创建 `O_EXCL` PID 锁文件实现，并自动清理已退出的陈旧 PID 锁。
 */
import { randomUUID } from "node:crypto"
import { mkdir, open, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

export interface DataDirLock {
  readonly lockPath: string
  release(): Promise<void>
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "EPERM"
  }
}

/** 尝试对指定数据目录加进程锁；若已有存活进程持有锁则立即抛出明确错误。 */
export async function acquireDataDirLock(dataDir: string, ownerTag = "workbench"): Promise<DataDirLock> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const lockPath = join(dataDir, ".workbench.lock")
  const lockId = randomUUID()

  const tryCreate = async (): Promise<boolean> => {
    try {
      const handle = await open(lockPath, "wx", 0o600)
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, lockId, owner: ownerTag, acquiredAtMs: Date.now() }), "utf8")
        await handle.sync()
      } finally {
        await handle.close()
      }
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "EEXIST") return false
      throw error
    }
  }

  if (!(await tryCreate())) {
    const raw = await readFile(lockPath, "utf8").catch(() => "")
    let existingPid = 0
    let existingOwner = "unknown"
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown; owner?: unknown }
      if (typeof parsed.pid === "number") existingPid = parsed.pid
      if (typeof parsed.owner === "string") existingOwner = parsed.owner
    } catch {
      // 锁文件损坏视为陈旧锁
    }
    if (existingPid > 0 && isProcessAlive(existingPid)) {
      throw new Error(`数据目录 ${dataDir} 已被运行中的进程占用 (pid=${existingPid}, owner=${existingOwner})，请使用 --data-dir 指定独立目录或先关闭对应实例。`)
    }
    await rm(lockPath, { force: true }).catch(() => {})
    if (!(await tryCreate())) {
      throw new Error(`数据目录 ${dataDir} 正被其他进程初始化，请稍后重试。`)
    }
  }

  let released = false
  return {
    lockPath,
    async release(): Promise<void> {
      if (released) return
      released = true
      try {
        const raw = await readFile(lockPath, "utf8")
        const parsed = JSON.parse(raw) as { pid?: unknown; lockId?: unknown }
        if (parsed.pid === process.pid && parsed.lockId === lockId) {
          await rm(lockPath, { force: true })
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
          // 读取或解析失败时绝不盲删他人可能刚刚新建的锁文件。
        }
      }
    },
  }
}
