#!/usr/bin/env node
/**
 * 【功能定义】Electron 全量一体包构建脚本（方案 2）：
 * 1. 构建全量 workspace（可 `--no-build` 跳过）并准备可重定位 Harness Python Agent 运行包。
 * 2. 将 `desktop/dist/{main,preload,renderer}` 与主进程精确运行时依赖闭包收口到隔离staging目录 `tmp/package/desktop-app/`。
 * 3. 若传入 `--origin` 或 `WORKBENCH_BUILD_SERVICE_ORIGIN`，生成随包下发的 `workbench-config.json`（不写死在源码中）。
 * 4. 通过 `electron-builder` 生成对应平台的安装包与 `.sha256` 校验文件，内嵌 `extraResources/harness-agent`。
 */
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { packageAgent, writeSha256File } from "./package-agent.mjs"

const require = createRequire(import.meta.url)
const yaml = require("js-yaml")
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

const RUNTIME_ROOT_DEPS = ["ajv", "ajv-formats", "tough-cookie", "@agentclientprotocol/sdk"]

function defaultPlatformFlag() {
  if (process.platform === "darwin") return "mac"
  if (process.platform === "win32") return "win"
  return "linux"
}

function normalizeHttpOrigin(raw) {
  const trimmed = raw?.trim().replace(/\/+$/, "")
  if (!trimmed) return undefined
  const parsed = new URL(trimmed)
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`--origin 仅支持 http/https 地址：${raw}`)
  }
  return trimmed
}

function parseArgs(argv) {
  const opts = {
    platform: defaultPlatformFlag(),
    arch: process.arch === "arm64" ? "arm64" : "x64",
    origin: process.env.WORKBENCH_BUILD_SERVICE_ORIGIN?.trim() || "",
    agentDir: "",
    skipAgent: false,
    dirOnly: false,
    noBuild: false,
    outDir: resolve(REPO_ROOT, "release/desktop"),
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "--skip-agent") opts.skipAgent = true
    else if (token === "--dir-only") opts.dirOnly = true
    else if (token === "--no-build") opts.noBuild = true
    else if (token === "--platform" && argv[i + 1]) opts.platform = argv[++i]
    else if (token.startsWith("--platform=")) opts.platform = token.slice(11)
    else if (token === "--arch" && argv[i + 1]) opts.arch = argv[++i]
    else if (token.startsWith("--arch=")) opts.arch = token.slice(7)
    else if (token === "--origin" && argv[i + 1]) opts.origin = argv[++i]
    else if (token.startsWith("--origin=")) opts.origin = token.slice(9)
    else if (token === "--agent-dir" && argv[i + 1]) opts.agentDir = resolve(argv[++i])
    else if (token.startsWith("--agent-dir=")) opts.agentDir = resolve(token.slice(12))
    else if (token === "--out-dir" && argv[i + 1]) opts.outDir = resolve(argv[++i])
    else if (token.startsWith("--out-dir=")) opts.outDir = resolve(token.slice(10))
    else if (token === "--help" || token === "-h") {
      console.log(`用法: node scripts/packaging/package-desktop.mjs [选项]
  --platform <mac|win|linux>  目标打包平台（默认当前宿主机）
  --arch <arm64|x64>          目标 CPU 架构（默认当前架构）
  --origin <url>              可选：构建期注入默认协作服务端地址 workbench-config.json
  --agent-dir <dir>           可选：复用已展开的 harness-agent 运行包目录
  --skip-agent                不内嵌 Harness Python Agent
  --dir-only                  仅生成展开后的 .app / unpacked 目录（用于快速调试）
  --no-build                  跳过 npm run build
  --out-dir <dir>             安装包输出目录（默认 release/desktop）`)
      process.exit(0)
    }
  }
  if (!["mac", "win", "linux"].includes(opts.platform)) {
    throw new Error(`不支持的打包平台：${opts.platform}`)
  }
  if (!["arm64", "x64"].includes(opts.arch)) {
    throw new Error(`不支持的目标架构：${opts.arch}`)
  }
  return opts
}

function findInstalledPackageDir(name, fromDir) {
  let cursor = fromDir
  while (true) {
    const candidate = join(cursor, "node_modules", ...name.split("/"))
    if (existsSync(join(candidate, "package.json"))) {
      return candidate
    }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  const rootCandidate = join(REPO_ROOT, "node_modules", ...name.split("/"))
  if (existsSync(join(rootCandidate, "package.json"))) return rootCandidate
  throw new Error(`未找到运行时依赖包：${name}`)
}

function copyRuntimeDependencyClosure(rootDeps, targetNodeModules) {
  const visited = new Map()
  const queue = rootDeps.map(name => ({ name, searchFrom: join(REPO_ROOT, "desktop") }))

  while (queue.length > 0) {
    const item = queue.shift()
    const pkgDir = findInstalledPackageDir(item.name, item.searchFrom)
    const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"))
    const pkgKey = `${manifest.name}@${manifest.version}`
    if (visited.has(pkgKey)) continue

    const targetDir = join(targetNodeModules, ...item.name.split("/"))
    if (existsSync(targetDir)) {
      // 同名不同版本冲突时保留在各自父包下；当前已知闭环无冲突。
      continue
    }
    visited.set(pkgKey, manifest)
    cpSync(pkgDir, targetDir, {
      recursive: true,
      dereference: true,
      filter: p => {
        const base = p.split(/[\\/]/).pop()
        return base !== ".bin" && base !== ".cache"
      },
    })

    const nextDeps = {
      ...(manifest.dependencies ?? {}),
      ...(manifest.optionalDependencies ?? {}),
    }
    for (const depName of Object.keys(nextDeps)) {
      queue.push({ name: depName, searchFrom: pkgDir })
    }
  }
  return visited
}

export async function packageDesktop(rawOptions = {}) {
  const opts = {
    platform: rawOptions.platform ?? defaultPlatformFlag(),
    arch: rawOptions.arch ?? (process.arch === "arm64" ? "arm64" : "x64"),
    origin: rawOptions.origin ? normalizeHttpOrigin(rawOptions.origin) : undefined,
    agentDir: rawOptions.agentDir ?? "",
    skipAgent: Boolean(rawOptions.skipAgent),
    dirOnly: Boolean(rawOptions.dirOnly),
    noBuild: Boolean(rawOptions.noBuild),
    outDir: resolve(rawOptions.outDir ?? join(REPO_ROOT, "release/desktop")),
  }

  const version = readFileSync(join(REPO_ROOT, "VERSION"), "utf8").trim()
  const desktopPkg = JSON.parse(readFileSync(join(REPO_ROOT, "desktop/package.json"), "utf8"))
  const electronVersion = String(desktopPkg.devDependencies?.electron ?? "").replace(/^[~^]/, "")
  if (!electronVersion) throw new Error("无法从 desktop/package.json 读取 electron 版本。")

  if (!opts.noBuild) {
    console.log("[package-desktop] 执行 npm run build...")
    execFileSync("npm", ["run", "build"], { cwd: REPO_ROOT, stdio: "inherit" })
  }

  let agentDir = opts.agentDir ? resolve(opts.agentDir) : ""
  if (!opts.skipAgent) {
    if (!agentDir) {
      const result = await packageAgent({ noArchive: true })
      agentDir = result.stageDir
    } else if (!existsSync(join(agentDir, "bundle-manifest.json"))) {
      throw new Error(`指定的 --agent-dir 缺少 bundle-manifest.json：${agentDir}`)
    }
  }

  const stageRoot = join(REPO_ROOT, "tmp/package")
  const appStageDir = join(stageRoot, "desktop-app")
  const resourcesStageDir = join(stageRoot, "desktop-resources")
  rmSync(appStageDir, { recursive: true, force: true })
  rmSync(resourcesStageDir, { recursive: true, force: true })
  mkdirSync(join(appStageDir, "dist"), { recursive: true })
  mkdirSync(join(appStageDir, "node_modules"), { recursive: true })

  for (const sub of ["main", "preload", "renderer"]) {
    const src = join(REPO_ROOT, "desktop/dist", sub)
    if (!existsSync(src)) throw new Error(`缺少桌面构建产物：${src}`)
    cpSync(src, join(appStageDir, "dist", sub), { recursive: true })
  }

  const rootDepVersions = {}
  const copied = copyRuntimeDependencyClosure(RUNTIME_ROOT_DEPS, join(appStageDir, "node_modules"))
  for (const name of RUNTIME_ROOT_DEPS) {
    const found = [...copied.values()].find(m => m.name === name)
    if (found) rootDepVersions[name] = found.version
  }

  writeFileSync(
    join(appStageDir, "package.json"),
    `${JSON.stringify(
      {
        name: "harness-workbench",
        version,
        description: "Harness Collaboration & Personal Workbench",
        author: "Harness Workbench",
        type: "module",
        main: "dist/main/index.js",
        dependencies: rootDepVersions,
      },
      null,
      2,
    )}\n`,
    "utf8",
  )

  const extraResources = []
  if (!opts.skipAgent && agentDir) {
    extraResources.push({ from: agentDir, to: "harness-agent" })
  }
  if (opts.origin) {
    mkdirSync(resourcesStageDir, { recursive: true })
    writeFileSync(
      join(resourcesStageDir, "workbench-config.json"),
      `${JSON.stringify({ serviceOrigin: opts.origin }, null, 2)}\n`,
      "utf8",
    )
    extraResources.push({ from: resourcesStageDir, to: "." })
  }

  const baseConfig = yaml.load(readFileSync(join(REPO_ROOT, "packaging/electron-builder.yml"), "utf8"))
  const hasSigning = Boolean(process.env.CSC_LINK || process.env.CSC_NAME)
  const macConfig = { ...(baseConfig.mac ?? {}) }
  if (hasSigning) delete macConfig.identity

  const runtimeConfig = {
    ...baseConfig,
    mac: macConfig,
    electronVersion,
    npmRebuild: false,
    buildDependenciesFromSource: false,
    nodeGypRebuild: false,
    directories: {
      output: opts.outDir,
    },
    extraResources,
  }

  const runtimeConfigPath = join(stageRoot, "electron-builder.runtime.json")
  writeFileSync(runtimeConfigPath, `${JSON.stringify(runtimeConfig, null, 2)}\n`, "utf8")

  rmSync(opts.outDir, { recursive: true, force: true })
  mkdirSync(opts.outDir, { recursive: true })

  const builderBin = join(
    REPO_ROOT,
    "node_modules/.bin",
    process.platform === "win32" ? "electron-builder.cmd" : "electron-builder",
  )
  const builderArgs = [
    "--projectDir",
    appStageDir,
    "--config",
    runtimeConfigPath,
    `--${opts.platform}`,
    `--${opts.arch}`,
    ...(opts.dirOnly ? ["--dir"] : []),
  ]

  console.log(`[package-desktop] 运行 electron-builder (${opts.platform}-${opts.arch})...`)
  execFileSync(builderBin, builderArgs, {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      ...(hasSigning ? {} : { CSC_IDENTITY_AUTO_DISCOVERY: "false" }),
    },
    stdio: "inherit",
  })

  const artifacts = []
  for (const entry of readdirSync(opts.outDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    if (entry.name.endsWith(".sha256") || entry.name.endsWith(".blockmap") || entry.name.endsWith(".yml")) continue
    if (!/\.(?:dmg|zip|exe|AppImage|deb|tar\.gz)$/.test(entry.name)) continue
    const full = join(opts.outDir, entry.name)
    const { hash } = writeSha256File(full)
    const sizeMiB = (statSync(full).size / (1024 * 1024)).toFixed(1)
    artifacts.push({ file: full, sizeMiB, sha256: hash })
    console.log(`[package-desktop] 制品：${entry.name} (${sizeMiB} MiB, sha256=${hash.slice(0, 12)}...)`)
  }

  return { version, outDir: opts.outDir, artifacts }
}

function isMainEntry() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry))
  } catch {
    return false
  }
}

if (isMainEntry()) {
  const opts = parseArgs(process.argv.slice(2))
  packageDesktop(opts).catch(error => {
    console.error(`[package-desktop] 失败：${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
