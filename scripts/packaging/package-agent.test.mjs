import assert from "node:assert/strict"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import {
  assertCrossPlatformBinaryIntegrity,
  buildNpmPackageManifest,
  buildSmokeEnv,
  findPythonInRoot,
  inspectTargetPythonOffline,
  installHarnessAgentPackage,
  materializePosixNpmBinaries,
  parseArgs,
  readAgentNpmManifest,
  readPeMachine,
  resolveNpmPackInvocation,
  resolveNpmPackageIdentity,
  runAcpSmoke,
  trimStandalonePython,
  uvPythonPlatformFor,
  writeLaunchers,
  writeNpmPackageFiles,
} from "./package-agent.mjs"
import {
  extractTrustedHost,
  locateExtractedPythonRoot,
  parseCiArgs,
  verifyFileSha256,
} from "./ci-build-agent.mjs"

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "harness-package-agent-test-"))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("package-agent npm platform packaging helpers", () => {
  it("parses npm, trim, and offline python-root flags", () => {
    const opts = parseArgs([
      "--python-root",
      "/offline/python-win32",
      "--npm",
      "--npm-scope",
      "@za38.03",
      "--npm-version",
      "0.2.1",
      "--npm-pack",
      "--no-archive",
    ])
    assert.equal(opts.npm, true)
    assert.equal(opts.npmPack, true)
    assert.equal(opts.noArchive, true)
    assert.equal(opts.npmScope, "@za38.03")
    assert.equal(opts.npmVersion, "0.2.1")
    assert.ok(opts.pythonRoot.endsWith("python-win32"))
  })

  it("finds standalone Python executable in win32 and posix offline roots", () => {
    withTempDir(dir => {
      const winRoot = join(dir, "win-py")
      mkdirSync(winRoot, { recursive: true })
      const winExe = join(winRoot, "python.exe")
      writeFileSync(winExe, "stub")
      assert.equal(findPythonInRoot(winRoot, "win32"), winExe)

      const posixRoot = join(dir, "posix-py")
      mkdirSync(join(posixRoot, "install", "bin"), { recursive: true })
      const posixExe = join(posixRoot, "install", "bin", "python3")
      writeFileSync(posixExe, "stub")
      assert.equal(findPythonInRoot(posixRoot, "darwin"), posixExe)

      assert.throws(() => findPythonInRoot(join(dir, "missing"), "win32"), /不存在/)
    })
  })

  it("trims unused GUI, header, and test assets while preserving site-packages", () => {
    withTempDir(dir => {
      const winPy = join(dir, "win-py")
      mkdirSync(join(winPy, "include"), { recursive: true })
      mkdirSync(join(winPy, "tcl"), { recursive: true })
      mkdirSync(join(winPy, "DLLs"), { recursive: true })
      mkdirSync(join(winPy, "Lib", "tkinter"), { recursive: true })
      mkdirSync(join(winPy, "Lib", "test"), { recursive: true })
      mkdirSync(join(winPy, "Lib", "site-packages", "harness_agent"), { recursive: true })
      writeFileSync(join(winPy, "DLLs", "tcl86t.dll"), "tcl")
      writeFileSync(join(winPy, "DLLs", "_tkinter.pyd"), "tk")
      writeFileSync(join(winPy, "DLLs", "_sqlite3.pyd"), "sqlite")
      writeFileSync(join(winPy, "Lib", "site-packages", "harness_agent", "__main__.py"), "print('ok')")

      trimStandalonePython(winPy, "win32")

      assert.equal(existsSync(join(winPy, "include")), false)
      assert.equal(existsSync(join(winPy, "tcl")), false)
      assert.equal(existsSync(join(winPy, "DLLs", "tcl86t.dll")), false)
      assert.equal(existsSync(join(winPy, "DLLs", "_tkinter.pyd")), false)
      assert.equal(existsSync(join(winPy, "Lib", "tkinter")), false)
      assert.equal(existsSync(join(winPy, "Lib", "test")), false)
      assert.equal(existsSync(join(winPy, "DLLs", "_sqlite3.pyd")), true)
      assert.equal(existsSync(join(winPy, "Lib", "site-packages", "harness_agent", "__main__.py")), true)
    })
  })

  it("builds a platform-constrained npm manifest and writes launcher PYTHONDONTWRITEBYTECODE=1", () => {
    withTempDir(dir => {
      const manifest = buildNpmPackageManifest({ platform: "win32", arch: "x64", version: "0.2.0" })
      assert.equal(manifest.name, "@za38.03/harness-agent-win32-x64")
      assert.deepEqual(manifest.os, ["win32"])
      assert.deepEqual(manifest.cpu, ["x64"])
      assert.equal(manifest.exports["./bundle-manifest.json"], "./bundle-manifest.json")
      assert.deepEqual(manifest.files, ["bundle-manifest.json", "python/**", "bin/**"])

      writeNpmPackageFiles(dir, manifest)
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))
      assert.equal(pkg.name, "@za38.03/harness-agent-win32-x64")

      writeLaunchers(dir, { name: "harness-agent", version: "0.2.0" }, "win32")
      const cmdText = readFileSync(join(dir, "bin", "harness-agent.cmd"), "utf8")
      const shText = readFileSync(join(dir, "bin", "harness-agent"), "utf8")
      assert.match(cmdText, /PYTHONDONTWRITEBYTECODE=1/)
      assert.match(cmdText, /-I -B -X utf8 -m harness_agent/)
      assert.match(shText, /PYTHONDONTWRITEBYTECODE=1/)
      assert.match(shText, /-I -B -X utf8 -m harness_agent/)
    })
  })

  it("materializes posix python3 symlink without duplicating the interpreter binary", () => {
    if (process.platform === "win32") return
    withTempDir(dir => {
      const binDir = join(dir, "bin")
      mkdirSync(binDir, { recursive: true })
      writeFileSync(join(binDir, "python3.12"), "binary-payload")
      symlinkSync("python3.12", join(binDir, "python3"))
      symlinkSync("python3.12", join(binDir, "python"))
      symlinkSync("idle3.12", join(binDir, "idle3"))

      materializePosixNpmBinaries(dir)

      assert.equal(existsSync(join(binDir, "python3")), true)
      assert.equal(lstatSync(join(binDir, "python3")).isSymbolicLink(), false)
      assert.equal(readFileSync(join(binDir, "python3"), "utf8"), "binary-payload")
      assert.equal(existsSync(join(binDir, "python3.12")), false)
      assert.equal(existsSync(join(binDir, "python")), false)
      assert.equal(existsSync(join(binDir, "idle3")), false)
    })
  })

  it("isolates Windows and POSIX smoke environment variables without leaking host temp/profile paths", () => {
    const winEnv = buildSmokeEnv({
      homeDir: "C:\\scratch\\home",
      scratchDir: "C:\\scratch",
      platform: "win32",
      parentEnv: {
        SYSTEMROOT: "C:\\Windows",
        systemdrive: "C:",
        pathext: ".COM;.EXE;.BAT;.CMD",
        TEMP: "C:\\Users\\real\\AppData\\Local\\Temp",
        APPDATA: "C:\\Users\\real\\AppData\\Roaming",
      },
      envOverrides: { PYTHONUTF8: "1" },
    })
    assert.equal(winEnv.PATH, "")
    assert.equal(winEnv.HOME, "C:\\scratch\\home")
    assert.equal(winEnv.USERPROFILE, "C:\\scratch\\home")
    assert.equal(winEnv.TEMP, "C:\\scratch")
    assert.equal(winEnv.TMP, "C:\\scratch")
    assert.equal(winEnv.LOCALAPPDATA, "C:\\scratch\\home")
    assert.equal(winEnv.APPDATA, "C:\\scratch\\home")
    assert.equal(winEnv.SystemRoot, "C:\\Windows")
    assert.equal(winEnv.SystemDrive, "C:")
    assert.equal(winEnv.PATHEXT, ".COM;.EXE;.BAT;.CMD")
    assert.equal(winEnv.PYTHONUTF8, "1")

    const posixEnv = buildSmokeEnv({
      homeDir: "/tmp/smoke/home",
      scratchDir: "/tmp/smoke",
      platform: "darwin",
      parentEnv: { SystemRoot: "C:\\Windows" },
      envOverrides: {},
    })
    assert.equal(posixEnv.PATH, "")
    assert.equal(posixEnv.TMPDIR, "/tmp/smoke")
    assert.equal("SystemRoot" in posixEnv, false)
    assert.equal("LOCALAPPDATA" in posixEnv, false)
  })

  it("only reuses npm_execpath for npm-cli.js and falls back safely for pnpm or direct node runs", () => {
    const winNpm = resolveNpmPackInvocation({
      platform: "win32",
      execPath: "C:\\nodejs\\node.exe",
      env: { npm_execpath: "C:\\nodejs\\node_modules\\npm\\bin\\npm-cli.js" },
      exists: () => true,
    })
    assert.deepEqual(winNpm, {
      command: "C:\\nodejs\\node.exe",
      args: ["C:\\nodejs\\node_modules\\npm\\bin\\npm-cli.js", "pack", "--json"],
      shell: false,
    })

    const winPnpm = resolveNpmPackInvocation({
      platform: "win32",
      execPath: "C:\\nodejs\\node.exe",
      env: { npm_execpath: "C:\\pnpm\\pnpm.cjs" },
      exists: () => true,
    })
    assert.deepEqual(winPnpm, {
      command: "npm.cmd",
      args: ["pack", "--json"],
      shell: true,
    })

    const posixDirect = resolveNpmPackInvocation({
      platform: "darwin",
      execPath: "/usr/local/bin/node",
      env: {},
      exists: () => false,
    })
    assert.deepEqual(posixDirect, {
      command: "npm",
      args: ["pack", "--json"],
      shell: false,
    })
  })

  it("waits for the ACP smoke child to exit before removing its scratch cwd", async () => {
    const markerDir = mkdtempSync(join(tmpdir(), "harness-smoke-marker-"))
    const markerFile = join(markerDir, "exited.txt")
    const stubScript = join(markerDir, "stub-acp.mjs")
    writeFileSync(
      stubScript,
      `import { existsSync, writeFileSync } from "node:fs"
process.stdin.setEncoding("utf8")
let buf = ""
process.stdin.on("data", chunk => {
  buf += chunk
  if (!buf.includes("\\n")) return
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }) + "\\n")
})
let exiting = false
const finish = () => {
  if (exiting) return
  exiting = true
  setTimeout(() => {
    writeFileSync(${JSON.stringify(markerFile)}, existsSync(process.cwd()) ? "cwd-intact" : "cwd-removed", "utf8")
    process.exit(0)
  }, 150)
}
process.on("SIGTERM", finish)
process.stdin.on("end", finish)
`,
      "utf8",
    )

    try {
      await runAcpSmoke(process.execPath, [stubScript], {})
      assert.equal(existsSync(markerFile), true, "runAcpSmoke 应在子进程完全退出后再返回")
      assert.equal(readFileSync(markerFile, "utf8"), "cwd-intact", "退出前不应删除子进程正在占用的工作目录")
    } finally {
      rmSync(markerDir, { recursive: true, force: true })
    }
  })

  it("resolves npm package name and version from agent/package.json with CLI/env overrides and cross-platform fallback", () => {
    const manifest = readAgentNpmManifest()
    assert.ok(manifest, "agent/package.json 应存在")
    assert.equal(manifest.name, "@za38.03/harness-agent-win32-x64")

    const winDefault = resolveNpmPackageIdentity({
      platform: "win32",
      arch: "x64",
      enableNpm: true,
      opts: {},
      agentManifest: { name: "@za38.03/harness-agent-win32-x64", version: "0.2.0-beta.1", os: ["win32"], cpu: ["x64"] },
      repoVersion: "0.2.0",
    })
    assert.deepEqual(winDefault, { name: "@za38.03/harness-agent-win32-x64", version: "0.2.0-beta.1" })

    const cliOverride = resolveNpmPackageIdentity({
      platform: "win32",
      arch: "x64",
      enableNpm: true,
      opts: { npmVersion: "0.2.0-beta.2", npmScope: "@custom", npmScopeExplicit: true },
      agentManifest: { name: "@za38.03/harness-agent-win32-x64", version: "0.2.0-beta.1", os: ["win32"], cpu: ["x64"] },
      repoVersion: "0.2.0",
    })
    assert.deepEqual(cliOverride, { name: "@custom/harness-agent-win32-x64", version: "0.2.0-beta.2" })

    const macFallback = resolveNpmPackageIdentity({
      platform: "darwin",
      arch: "arm64",
      enableNpm: true,
      opts: {},
      agentManifest: { name: "@za38.03/harness-agent-win32-x64", version: "0.2.0-beta.1", os: ["win32"], cpu: ["x64"] },
      repoVersion: "0.2.0",
    })
    assert.deepEqual(macFallback, { name: "@za38.03/harness-agent-darwin-arm64", version: "0.2.0-beta.1" })
  })

  it("inspects offline Windows Python roots without executing python.exe and maps uv platforms", () => {
    assert.equal(uvPythonPlatformFor("win32", "x64"), "x86_64-pc-windows-msvc")
    assert.equal(uvPythonPlatformFor("linux", "x64"), "x86_64-unknown-linux-gnu")
    assert.throws(() => uvPythonPlatformFor("freebsd", "x64"), /不支持/)

    withTempDir(dir => {
      const pyRoot = join(dir, "cpython-win")
      mkdirSync(join(pyRoot, "include"), { recursive: true })
      const pyExe = join(pyRoot, "python.exe")
      writeFileSync(pyExe, "stub")
      writeFileSync(join(pyRoot, "include", "patchlevel.h"), '#define PY_VERSION "3.12.13"\n', "utf8")

      const info = inspectTargetPythonOffline(pyExe, "win32")
      assert.equal(info.version, "3.12.13")
      assert.equal(info.majorMinor, "3.12")
      assert.ok(info.purelib.endsWith(join("Lib", "site-packages")))

      assert.throws(() => inspectTargetPythonOffline(pyExe, "win32", "3.11"), /不一致/)

      const dllOnlyRoot = join(dir, "cpython-dll-only")
      mkdirSync(dllOnlyRoot, { recursive: true })
      const dllPyExe = join(dllOnlyRoot, "python.exe")
      writeFileSync(dllPyExe, "stub")
      writeFileSync(join(dllOnlyRoot, "python312.dll"), "stub")
      const dllInfo = inspectTargetPythonOffline(dllPyExe, "win32")
      assert.equal(dllInfo.version, "3.12")
      assert.equal(dllInfo.majorMinor, "3.12")
    })
  })

  it("installs pure-Python harness_agent and generates standard .dist-info metadata without host Python 3.11+", () => {
    withTempDir(dir => {
      const targetSitePackages = join(dir, "site-packages")
      const result = installHarnessAgentPackage(join(process.cwd(), "agent"), targetSitePackages)
      assert.equal(result.version, "0.2.0")
      assert.equal(existsSync(join(targetSitePackages, "harness_agent", "__main__.py")), true)
      assert.equal(existsSync(join(targetSitePackages, "harness_agent", "protocol", "protocol_v3.json")), true)
      assert.match(readFileSync(join(result.distInfoDir, "METADATA"), "utf8"), /Name: harness-agent/)
      assert.match(readFileSync(join(result.distInfoDir, "entry_points.txt"), "utf8"), /harness-agent = harness_agent.__main__:main/)
      const record = readFileSync(join(result.distInfoDir, "RECORD"), "utf8")
      assert.match(record, /harness_agent\/__main__\.py,sha256=/)
      assert.match(record, /harness_agent-0\.2\.0\.dist-info\/RECORD,,/)
    })
  })

  it("validates Windows PE64 binary integrity and rejects Linux .so, wrong arch, wrong ABI, or unpatched deepagents", () => {
    const makePeBuffer = (machine) => {
      const buf = Buffer.alloc(0x100)
      buf[0] = 0x4d
      buf[1] = 0x5a
      buf.writeUInt32LE(0x80, 0x3c)
      buf[0x80] = 0x50
      buf[0x81] = 0x45
      buf[0x82] = 0x00
      buf[0x83] = 0x00
      buf.writeUInt16LE(machine, 0x84)
      return buf
    }

    withTempDir(dir => {
      const stageDir = join(dir, "stage")
      const pyDir = join(stageDir, "python")
      const sitePackages = join(pyDir, "Lib", "site-packages")
      mkdirSync(join(sitePackages, "pydantic_core"), { recursive: true })
      mkdirSync(join(sitePackages, "deepagents-0.7.3.dist-info"), { recursive: true })
      mkdirSync(join(pyDir, "Scripts"), { recursive: true })

      writeFileSync(join(pyDir, "python.exe"), makePeBuffer(0x8664))
      writeFileSync(join(pyDir, "vcruntime140.dll"), makePeBuffer(0x8664))
      writeFileSync(join(sitePackages, "pydantic_core", "_pydantic_core.cp312-win_amd64.pyd"), makePeBuffer(0x8664))
      writeFileSync(
        join(sitePackages, "deepagents-0.7.3.dist-info", "METADATA"),
        "Name: deepagents\nVersion: 0.7.3\nX-Harness-Dependency-Patch: harness-deepagents-0.7.3-no-anthropic-1\n",
        "utf8",
      )

      assert.equal(readPeMachine(join(pyDir, "python.exe")), 0x8664)
      const report = assertCrossPlatformBinaryIntegrity(stageDir, sitePackages, {
        targetPlatform: "win32",
        targetArch: "x64",
        pythonMajorMinor: "3.12",
      })
      assert.equal(report.pydCount, 1)
      assert.equal(report.hasVcRuntime, true)

      // Reject Linux .so leak
      const straySo = join(sitePackages, "stray.cpython-312-x86_64-linux-gnu.so")
      writeFileSync(straySo, "elf")
      assert.throws(
        () => assertCrossPlatformBinaryIntegrity(stageDir, sitePackages, { targetPlatform: "win32", targetArch: "x64", pythonMajorMinor: "3.12" }),
        /非 Windows 共享库/,
      )
      rmSync(straySo)

      // Reject wrong cp311 ABI tag on 3.12 build
      const wrongAbi = join(sitePackages, "orjson.cp311-win_amd64.pyd")
      writeFileSync(wrongAbi, makePeBuffer(0x8664))
      assert.throws(
        () => assertCrossPlatformBinaryIntegrity(stageDir, sitePackages, { targetPlatform: "win32", targetArch: "x64", pythonMajorMinor: "3.12" }),
        /Python ABI 不匹配/,
      )
      rmSync(wrongAbi)

      // Reject 32-bit x86 PE binary (0x014c) in x64 package
      const wrongArch = join(sitePackages, "bad.cp312-win_amd64.pyd")
      writeFileSync(wrongArch, makePeBuffer(0x014c))
      assert.throws(
        () => assertCrossPlatformBinaryIntegrity(stageDir, sitePackages, { targetPlatform: "win32", targetArch: "x64", pythonMajorMinor: "3.12" }),
        /架构不匹配/,
      )
      rmSync(wrongArch)

      // Reject uv.exe residue in python/Scripts
      const strayUv = join(pyDir, "Scripts", "uv.exe")
      writeFileSync(strayUv, makePeBuffer(0x8664))
      assert.throws(
        () => assertCrossPlatformBinaryIntegrity(stageDir, sitePackages, { targetPlatform: "win32", targetArch: "x64", pythonMajorMinor: "3.12" }),
        /残留构建工具/,
      )
      rmSync(strayUv)
    })
  })

  it("parses ci-build-agent args, validates SHA-256, extracts HTTP trusted host, and locates extracted Python roots", () => {
    const ciOpts = parseCiArgs(
      ["--target-platform", "win32", "--target-arch", "x64", "--pypi-index", "http://pypi.internal/simple", "--npm-version", "0.2.0-beta.1"],
      {},
    )
    assert.equal(ciOpts.targetPlatform, "win32")
    assert.equal(ciOpts.targetArch, "x64")
    assert.equal(ciOpts.npmVersion, "0.2.0-beta.1")
    assert.equal(extractTrustedHost("http://pypi.internal/simple"), "pypi.internal")
    assert.equal(extractTrustedHost("https://pypi.internal/simple"), "")

    withTempDir(dir => {
      const sample = join(dir, "sample.bin")
      writeFileSync(sample, "hello")
      const validHash = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
      assert.equal(verifyFileSha256(sample, validHash), validHash)
      assert.throws(() => verifyFileSha256(sample, "0".repeat(64)), /SHA-256 校验失败/)

      const wrapped = join(dir, "extract-wrapped")
      mkdirSync(join(wrapped, "python"), { recursive: true })
      writeFileSync(join(wrapped, "python", "python.exe"), "stub")
      assert.equal(locateExtractedPythonRoot(wrapped, "win32"), join(wrapped, "python"))
    })
  })
})
