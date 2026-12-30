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
  inlineLangchainCoreVersion,
  installHarnessAgentPackage,
  materializePosixNpmBinaries,
  parseArgs,
  pruneRedundantSitePackages,
  pthHasAbsolutePath,
  readAgentNpmManifest,
  readPeMachine,
  renameAcpTaskModule,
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
  resolveDistTarballName,
  selectUvWheelUrl,
  stampRootPublishMetadata,
  verifyFileSha256,
  writeAgentManifest,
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
    assert.equal(ciOpts.fixedFilename, false)
    assert.equal(parseCiArgs(["--fixed-filename"], {}).fixedFilename, true)
    assert.equal(
      resolveDistTarballName({ version: "0.2.1-beta.1", targetPlatform: "win32", targetArch: "x64" }),
      "harness-agent-0.2.1-beta.1-win32-x64.tgz",
    )
    assert.equal(
      resolveDistTarballName({ version: "0.2.1", targetPlatform: "win32", targetArch: "x64", fixedFilename: true }),
      "harness-agent-win32-x64.tgz",
    )
    assert.throws(
      () => resolveDistTarballName({ version: "../evil", targetPlatform: "win32", targetArch: "x64" }),
      /版本号非法/,
    )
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

  it("writes the object-storage distribution manifest from the real tarball and agent package.json", () => {
    withTempDir(dir => {
      const repoRoot = join(dir, "repo")
      mkdirSync(join(repoRoot, "agent"), { recursive: true })
      writeFileSync(
        join(repoRoot, "agent", "package.json"),
        JSON.stringify({ name: "@za38.03/harness-agent-win32-x64", version: "0.2.0-beta.1" }),
      )
      const distDir = join(dir, "dist")
      mkdirSync(distDir, { recursive: true })
      const fileName = "harness-agent-win32-x64.tgz"
      writeFileSync(join(distDir, fileName), "tarball-bytes")
      const sha256 = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"

      const { manifestPath, manifest } = writeAgentManifest({
        distDir,
        fileName,
        sha256: sha256.toUpperCase(),
        repoRoot,
        targetPlatform: "win32",
        targetArch: "x64",
        builtAt: new Date("2026-12-23T00:00:00.000Z"),
      })

      assert.deepEqual(JSON.parse(readFileSync(manifestPath, "utf8")), {
        schemaVersion: 1,
        name: "@za38.03/harness-agent-win32-x64",
        version: "0.2.0-beta.1",
        platform: "win32",
        arch: "x64",
        file: fileName,
        sha256,
        size: 13,
        builtAt: "2026-12-23T00:00:00.000Z",
      })
      assert.equal(manifestPath, join(distDir, "agent-manifest.json"))

      const overrideFile = "harness-agent-0.2.1-win32-x64.tgz"
      writeFileSync(join(distDir, overrideFile), "tarball-v2")
      const overridden = writeAgentManifest({
        distDir,
        fileName: overrideFile,
        sha256,
        repoRoot,
        name: "@za38.03/harness-agent-win32-x64",
        version: "0.2.1",
        targetPlatform: "win32",
        targetArch: "x64",
        builtAt: new Date("2026-12-24T00:00:00.000Z"),
      })
      assert.equal(overridden.manifest.version, "0.2.1")
      assert.equal(overridden.manifest.file, overrideFile)
      assert.equal(overridden.manifest.size, 10)

      assert.throws(
        () => writeAgentManifest({ distDir, fileName: "missing.tgz", sha256, repoRoot, targetPlatform: "win32", targetArch: "x64" }),
        /产物不存在/,
      )
    })
  })

  it("selects the host-matching uv wheel from the internal simple index page", () => {
    const indexPageUrl = "https://pypi.example.internal/artifactory/api/pypi/group-pypi/simple/uv/"
    const html = `<html><body>
<a href="../../aa/uv-0.11.1-py3-none-macosx_11_0_arm64.whl#sha256=1" data-requires-python="&gt;=3.8">uv-0.11.1-py3-none-macosx_11_0_arm64.whl</a>
<a href="../../bb/uv-0.11.1-py3-none-win_amd64.whl#sha256=2">uv-0.11.1-py3-none-win_amd64.whl</a>
<a href="../../cc/uv-0.11.1-py3-none-manylinux_2_17_aarch64.manylinux2014_aarch64.whl#sha256=3">uv-0.11.1-py3-none-manylinux_2_17_aarch64.manylinux2014_aarch64.whl</a>
<a href="../../dd/uv-0.11.1-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl#sha256=4">uv-0.11.1-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl</a>
<a href="../../ee/uv-0.10.0-py3-none-manylinux_2_17_x86_64.whl#sha256=5">uv-0.10.0-py3-none-manylinux_2_17_x86_64.whl</a>
</body></html>`
    const base = "https://pypi.example.internal/artifactory/api/pypi/group-pypi"

    assert.equal(
      selectUvWheelUrl(html, { uvVersion: "0.11.1", platform: "linux", arch: "x64", indexPageUrl }),
      `${base}/dd/uv-0.11.1-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl`,
    )
    assert.equal(
      selectUvWheelUrl(html, { uvVersion: "0.11.1", platform: "linux", arch: "arm64", indexPageUrl }),
      `${base}/cc/uv-0.11.1-py3-none-manylinux_2_17_aarch64.manylinux2014_aarch64.whl`,
    )
    assert.equal(
      selectUvWheelUrl(html, { uvVersion: "0.11.1", platform: "win32", arch: "x64", indexPageUrl }),
      `${base}/bb/uv-0.11.1-py3-none-win_amd64.whl`,
    )
    assert.equal(selectUvWheelUrl(html, { uvVersion: "9.9.9", platform: "linux", arch: "x64", indexPageUrl }), "")
  })

  it("prunes dependency tests directories and unusable integration modules", () => {
    withTempDir(dir => {
      const sitePackages = join(dir, "site-packages")
      mkdirSync(join(sitePackages, "google", "genai", "tests", "transformers"), { recursive: true })
      writeFileSync(join(sitePackages, "google", "genai", "tests", "transformers", "__init__.py"), "")
      mkdirSync(join(sitePackages, "langsmith", "integrations", "claude_agent_sdk"), { recursive: true })
      writeFileSync(join(sitePackages, "langsmith", "integrations", "claude_agent_sdk", "__init__.py"), "")
      writeFileSync(join(sitePackages, "langsmith", "integrations", "__init__.py"), "")
      mkdirSync(join(sitePackages, "langgraph", "cache", "redis"), { recursive: true })
      writeFileSync(join(sitePackages, "langgraph", "cache", "redis", "__init__.py"), "")
      writeFileSync(join(sitePackages, "langgraph", "cache", "__init__.py"), "")
      mkdirSync(join(sitePackages, "pydantic"), { recursive: true })
      writeFileSync(join(sitePackages, "pydantic", "main.py"), "")

      const removed = pruneRedundantSitePackages(sitePackages)

      assert.deepEqual(removed.sort(), [
        join("google", "genai", "tests"),
        join("langgraph", "cache", "redis"),
        join("langsmith", "integrations", "claude_agent_sdk"),
      ].sort())
      assert.equal(existsSync(join(sitePackages, "google", "genai", "tests")), false)
      assert.equal(existsSync(join(sitePackages, "langsmith", "integrations", "claude_agent_sdk")), false)
      assert.equal(existsSync(join(sitePackages, "langgraph", "cache", "redis")), false)
      assert.equal(existsSync(join(sitePackages, "langsmith", "integrations", "__init__.py")), true)
      assert.equal(existsSync(join(sitePackages, "langgraph", "cache", "__init__.py")), true)
      assert.equal(existsSync(join(sitePackages, "pydantic", "main.py")), true)
    })
  })

  it("distinguishes relative .pth entries from build-machine absolute paths", () => {
    assert.equal(pthHasAbsolutePath("win32\nwin32\\lib\nPythonwin"), false)
    assert.equal(pthHasAbsolutePath("import sys; sys.path.append('x')"), false)
    assert.equal(pthHasAbsolutePath("C:\\Python312\\Lib"), true)
    assert.equal(pthHasAbsolutePath("C:/Python312/Lib"), true)
    assert.equal(pthHasAbsolutePath("/usr/lib/python3.12/site-packages"), true)
    assert.equal(pthHasAbsolutePath("\\\\server\\share"), true)
  })

  it("renames the acp task subpackage and rewrites both importers and RECORD", () => {
    withTempDir(dir => {
      const sitePackages = join(dir, "site-packages")
      const acpDir = join(sitePackages, "acp")
      mkdirSync(join(acpDir, "task"), { recursive: true })
      writeFileSync(
        join(acpDir, "task", "__init__.py"),
        "from .sender import MessageSender\nfrom .supervisor import TaskSupervisor\n",
        "utf8",
      )
      writeFileSync(join(acpDir, "task", "sender.py"), "from .supervisor import TaskSupervisor\n", "utf8")
      writeFileSync(join(acpDir, "task", "supervisor.py"), "class TaskSupervisor:\n    pass\n", "utf8")
      writeFileSync(join(acpDir, "connection.py"), "from .task import MessageSender, TaskSupervisor\n", "utf8")
      writeFileSync(join(acpDir, "_transport.py"), "if TYPE_CHECKING:\n    from .task import MessageSender\n", "utf8")
      const distInfo = join(sitePackages, "agent_client_protocol-0.12.1.dist-info")
      mkdirSync(distInfo, { recursive: true })
      writeFileSync(
        join(distInfo, "RECORD"),
        "acp/task/__init__.py,sha256=x,1\nacp/connection.py,sha256=y,2\n",
        "utf8",
      )

      const changes = renameAcpTaskModule(sitePackages)

      assert.equal(existsSync(join(acpDir, "task")), false)
      assert.equal(existsSync(join(acpDir, "_async_jobs", "__init__.py")), true)
      assert.equal(readFileSync(join(acpDir, "connection.py"), "utf8").includes("from ._async_jobs import"), true)
      assert.equal(readFileSync(join(acpDir, "_transport.py"), "utf8").includes("from ._async_jobs import"), true)
      assert.equal(
        readFileSync(join(distInfo, "RECORD"), "utf8").includes("acp/_async_jobs/__init__.py"),
        true,
      )
      assert.deepEqual(changes.sort(), [
        "acp/_transport.py",
        "acp/connection.py",
        "acp/task/ -> acp/_async_jobs/",
        "agent_client_protocol-0.12.1.dist-info/RECORD",
      ].sort())
    })
  })

  it("returns no changes when the acp task subpackage is already absent", () => {
    withTempDir(dir => {
      const sitePackages = join(dir, "site-packages")
      mkdirSync(join(sitePackages, "acp"), { recursive: true })
      assert.deepEqual(renameAcpTaskModule(sitePackages), [])
    })
  })

  it("inlines the langchain-core version literal so static scanners can read it", () => {
    withTempDir(dir => {
      const sitePackages = join(dir, "site-packages")
      const pkgDir = join(sitePackages, "langchain_core")
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, "version.py"), '"""Version information."""\n\nVERSION = "1.6.13"\n', "utf8")
      writeFileSync(
        join(pkgDir, "__init__.py"),
        "from langchain_core.version import VERSION\n\n__version__ = VERSION\n",
        "utf8",
      )

      assert.deepEqual(inlineLangchainCoreVersion(sitePackages), ["langchain_core/__init__.py -> 1.6.13"])
      const initText = readFileSync(join(pkgDir, "__init__.py"), "utf8")
      assert.equal(initText.includes('__version__ = "1.6.13"'), true)
      assert.equal(initText.includes("__version__ = VERSION"), false)
      assert.equal(initText.includes("from langchain_core.version import VERSION"), true)
      assert.deepEqual(inlineLangchainCoreVersion(sitePackages), [])
    })
  })

  it("leaves langchain-core untouched when the package is absent", () => {
    withTempDir(dir => {
      const sitePackages = join(dir, "site-packages")
      mkdirSync(sitePackages, { recursive: true })
      assert.deepEqual(inlineLangchainCoreVersion(sitePackages), [])
    })
  })

  it("stamps the publishable package metadata into the root manifest only in CI", () => {
    withTempDir(dir => {
      mkdirSync(join(dir, "agent"), { recursive: true })
      writeFileSync(
        join(dir, "package.json"),
        `${JSON.stringify({ name: "workbench", private: true, workspaces: ["web"] }, null, 2)}\n`,
        "utf8",
      )
      writeFileSync(
        join(dir, "agent", "package.json"),
        `${JSON.stringify({
          name: "@za38.03/harness-agent-win32-x64",
          version: "0.2.0-beta.1",
          license: "UNLICENSED",
          os: ["win32"],
          cpu: ["x64"],
          files: ["bin/**"],
        }, null, 2)}\n`,
        "utf8",
      )

      assert.equal(stampRootPublishMetadata(dir, {}), null)
      assert.equal(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name, "workbench")

      assert.equal(stampRootPublishMetadata(dir, { CI: "true" }), "@za38.03/harness-agent-win32-x64@0.2.0-beta.1")
      const stamped = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))
      assert.equal(stamped.name, "@za38.03/harness-agent-win32-x64")
      assert.equal(stamped.version, "0.2.0-beta.1")
      assert.equal(stamped.private, false)
      assert.equal(stamped.workspaces, undefined)
      const backup = JSON.parse(readFileSync(join(dir, "package.json.ci-original"), "utf8"))
      assert.equal(backup.name, "workbench")

      assert.equal(
        stampRootPublishMetadata(dir, { HARNESS_CI_PUBLISH_METADATA: "1", HARNESS_NPM_VERSION: "0.2.1-override" }),
        "@za38.03/harness-agent-win32-x64@0.2.1-override",
      )
      assert.equal(JSON.parse(readFileSync(join(dir, "package.json.ci-original"), "utf8")).name, "workbench")
      assert.equal(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version, "0.2.1-override")

      assert.equal(
        stampRootPublishMetadata(dir, { CI: "true" }, { version: "0.2.2-arg" }),
        "@za38.03/harness-agent-win32-x64@0.2.2-arg",
      )
      assert.equal(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version, "0.2.2-arg")
    })
  })
})
