/**
 * 桌面启动器参数透传与进程组回收单元测试（位于 `scripts/workbench/`，避免跨包相对导入）。
 * 覆盖 `--user-data-dir` 透传、畸形/空值 fail-closed，以及成功/失败/超时/取消四种进程树清理路径。
 */
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { setTimeout as pause } from "node:timers/promises"
import {
  buildElectronViteCliArgs,
  extractUserDataDir,
  isProcessAlive,
  spawnManagedProcess,
  splitElectronViteArgs,
} from "./electron-runner.mjs"

test("splitElectronViteArgs / buildElectronViteCliArgs 稳定透传 --user-data-dir 并拦截非法空值", () => {
  const s1 = splitElectronViteArgs(["--user-data-dir=/tmp/a", "--remote-debugging-port=0"])
  assert.deepEqual(s1.viteArgs, [])
  assert.deepEqual(s1.electronArgs, ["--user-data-dir=/tmp/a", "--remote-debugging-port=0"])
  assert.equal(s1.userDataDir, resolve("/tmp/a"))

  // 兼容 npm run dev -- -- --user-data-dir=... 留下的多余分隔符。
  const s2 = buildElectronViteCliArgs("dev", ["--", "--", "--user-data-dir=/tmp/b", "--inspect=0"])
  assert.deepEqual(s2.cliArgs, ["dev", "--", "--user-data-dir=/tmp/b", "--inspect=0"])
  assert.equal(s2.userDataDir, resolve("/tmp/b"))

  // 混合 electron-vite 选项与空格分隔的 --user-data-dir。
  const s3 = buildElectronViteCliArgs("preview", ["--mode", "test", "--user-data-dir", "/tmp/c"], { defaultSkipBuild: true })
  assert.deepEqual(s3.cliArgs, ["preview", "--mode", "test", "--skipBuild", "--", "--user-data-dir", "/tmp/c"])
  assert.equal(s3.userDataDir, resolve("/tmp/c"))

  // 恶意或缺失参数 fail-closed。
  assert.throws(() => extractUserDataDir(["--user-data-dir="]), /--user-data-dir/)
  assert.throws(() => extractUserDataDir(["--user-data-dir"]), /--user-data-dir/)
  assert.throws(() => extractUserDataDir(["--user-data-dir", "--inspect=0"]), /--user-data-dir/)
  assert.throws(() => extractUserDataDir(["--user-data-dir=/tmp/bad\npath"]), /--user-data-dir/)
})

test("spawnManagedProcess 在成功、失败、超时与取消四种路径下均清理整组派生进程", {
  skip: process.platform === "win32",
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "hc-runner-tree-"))
  const helperCode = `
    const { spawn } = require("node:child_process");
    const { writeFileSync } = require("node:fs");
    const mode = process.argv[1];
    const pidFile = process.argv[2];
    const ignoreTerm = mode === "timeout-stubborn";
    const child = spawn(process.execPath, ["-e",
      (ignoreTerm ? 'process.on("SIGTERM", () => {});' : "") + 'setInterval(() => {}, 10000);'
    ], { stdio: "ignore" });
    writeFileSync(pidFile, String(child.pid));
    if (mode === "parent-exit-ok") process.exit(0);
    if (mode === "parent-exit-fail") process.exit(2);
    if (ignoreTerm) process.on("SIGTERM", () => {});
    setInterval(() => {}, 10000);
  `
  async function waitPid(file) {
    for (let i = 0; i < 100; i += 1) {
      try {
        const raw = (await readFile(file, "utf8")).trim()
        if (raw) return Number(raw)
      } catch { /* 等待写出。 */ }
      await pause(20)
    }
    throw new Error("未写入子进程 PID")
  }

  try {
    // 1. 父启动器正常退出（0），残留孙进程被整组清理。
    const f1 = join(dir, "ok.pid")
    let cleaned1 = 0
    const m1 = spawnManagedProcess(process.execPath, ["-e", helperCode, "parent-exit-ok", f1], {
      stdio: "ignore",
      graceMs: 300,
      onCleanup: () => { cleaned1 += 1 },
    })
    const r1 = await m1.wait()
    const g1 = await waitPid(f1)
    assert.equal(r1.code, 0)
    assert.equal(cleaned1, 1)
    assert.equal(isProcessAlive(g1), false, "父进程正常退出后不应残留孙进程")

    // 2. 父启动器异常退出（2），残留孙进程被整组清理。
    const f2 = join(dir, "fail.pid")
    let cleaned2 = 0
    const m2 = spawnManagedProcess(process.execPath, ["-e", helperCode, "parent-exit-fail", f2], {
      stdio: "ignore",
      graceMs: 300,
      onCleanup: () => { cleaned2 += 1 },
    })
    const r2 = await m2.wait()
    const g2 = await waitPid(f2)
    assert.equal(r2.code, 2)
    assert.equal(cleaned2, 1)
    assert.equal(isProcessAlive(g2), false, "父进程失败退出后不应残留孙进程")

    // 3. 超时且忽略 SIGTERM 的顽固进程组，升级 SIGKILL 彻底清理。
    const f3 = join(dir, "timeout.pid")
    let cleaned3 = 0
    const m3 = spawnManagedProcess(process.execPath, ["-e", helperCode, "timeout-stubborn", f3], {
      stdio: "ignore",
      timeoutMs: 180,
      graceMs: 180,
      onCleanup: () => { cleaned3 += 1 },
    })
    const g3 = await waitPid(f3)
    const r3 = await m3.wait()
    assert.equal(r3.reason, "timeout")
    assert.equal(r3.escalatedToKill, true)
    assert.equal(cleaned3, 1)
    assert.equal(isProcessAlive(m3.child.pid), false)
    assert.equal(isProcessAlive(g3), false)

    // 4. AbortSignal 取消，整组退出并执行 onCleanup。
    const f4 = join(dir, "abort.pid")
    let cleaned4 = 0
    const controller = new AbortController()
    const m4 = spawnManagedProcess(process.execPath, ["-e", helperCode, "stay", f4], {
      stdio: "ignore",
      signal: controller.signal,
      graceMs: 400,
      onCleanup: () => { cleaned4 += 1 },
    })
    const g4 = await waitPid(f4)
    controller.abort()
    const r4 = await m4.wait()
    assert.equal(r4.reason, "aborted")
    assert.equal(cleaned4, 1)
    assert.equal(isProcessAlive(m4.child.pid), false)
    assert.equal(isProcessAlive(g4), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
