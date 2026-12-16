import assert from "node:assert/strict"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import {
  buildNpmPackageManifest,
  findPythonInRoot,
  materializePosixNpmBinaries,
  parseArgs,
  trimStandalonePython,
  writeLaunchers,
  writeNpmPackageFiles,
} from "./package-agent.mjs"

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
})
