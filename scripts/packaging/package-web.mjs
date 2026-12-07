#!/usr/bin/env node
/**
 * 【功能定义】Web 个人工作台 + Harness Agent 内网分发打包脚本（方案 3）：
 * 1. 构建 `web` 与上游 workspace，并通过 `esbuild` 将 `web/src/server/cli.ts` 打成零 `node_modules` 单文件 `server.mjs`。
 * 2. 打包约 2 MiB 跨平台通用 `workbench-web-app-<version>.{tar.gz,zip}`（供 POSIX 与 Windows 安装脚本共用）。
 * 3. 复用或生成当前平台可重定位 `harness-agent-<version>-<platform>-<arch>.{tar.gz,zip}`。
 * 4. 可选开启 `--bundle-node` 将便携 Node 二进制一并打入 `node-runtime-<nodeVer>-<platform>-<arch>`。
 * 5. 生成/增量合并多平台 `release/web/manifest.json` 并复制 `install.sh` / `install.ps1`。
 */
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { build as esbuild } from "esbuild"
import { createArchiveFromDir, packageAgent, writeSha256File } from "./package-agent.mjs"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

function validateSafeDefaultUrl(raw, label) {
  const trimmed = raw?.trim().replace(/\/+$/, "") ?? ""
  if (!trimmed) return ""
  if (/[\s"'`$\\;]/.test(trimmed)) {
    throw new Error(`${label} 包含不安全字符（空白、引号、反斜杠或分号）：${raw}`)
  }
  const parsed = new URL(trimmed)
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} 仅支持 http/https 地址：${raw}`)
  }
  return trimmed
}

function replaceRequiredPlaceholder(content, target, replacement, fileName) {
  if (!content.includes(target)) {
    throw new Error(`安装脚本模板 ${fileName} 缺少占位符：${target}`)
  }
  return content.replace(target, replacement)
}

function renderInstallerScripts(outDir, defaults) {
  const shSrc = readFileSync(join(REPO_ROOT, "packaging/install.sh"), "utf8")
  let shOut = shSrc
  shOut = replaceRequiredPlaceholder(shOut, 'DEFAULT_BASE_URL=""', `DEFAULT_BASE_URL="${defaults.defaultBaseUrl}"`, "install.sh")
  shOut = replaceRequiredPlaceholder(shOut, 'DEFAULT_ORIGIN=""', `DEFAULT_ORIGIN="${defaults.defaultOrigin}"`, "install.sh")
  shOut = replaceRequiredPlaceholder(shOut, 'DEFAULT_BUNDLE_NODE="0"', `DEFAULT_BUNDLE_NODE="${defaults.defaultBundleNode ? "1" : "0"}"`, "install.sh")
  const shDst = join(outDir, "install.sh")
  writeFileSync(shDst, shOut, "utf8")
  if (process.platform !== "win32") chmodSync(shDst, 0o755)

  const psSrc = readFileSync(join(REPO_ROOT, "packaging/install.ps1"), "utf8")
  let psOut = psSrc
  psOut = replaceRequiredPlaceholder(psOut, '$DefaultBaseUrl = ""', `$DefaultBaseUrl = "${defaults.defaultBaseUrl}"`, "install.ps1")
  psOut = replaceRequiredPlaceholder(psOut, '$DefaultOrigin = ""', `$DefaultOrigin = "${defaults.defaultOrigin}"`, "install.ps1")
  psOut = replaceRequiredPlaceholder(psOut, '$DefaultBundleNode = $false', `$DefaultBundleNode = ${defaults.defaultBundleNode ? "$true" : "$false"}`, "install.ps1")
  writeFileSync(join(outDir, "install.ps1"), psOut, "utf8")
}

function parseArgs(argv) {
  const opts = {
    outDir: resolve(REPO_ROOT, "release/web"),
    agentArchive: "",
    skipAgent: false,
    bundleNode: false,
    defaultBundleNode: process.env.WORKBENCH_DEFAULT_BUNDLE_NODE === "1",
    defaultBaseUrl: process.env.WORKBENCH_PUBLISH_BASE_URL?.trim() || "",
    defaultOrigin: process.env.WORKBENCH_BUILD_SERVICE_ORIGIN?.trim() || "",
    nodeBin: "",
    noBuild: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "--skip-agent") opts.skipAgent = true
    else if (token === "--bundle-node") opts.bundleNode = true
    else if (token === "--default-bundle-node") opts.defaultBundleNode = true
    else if (token === "--no-build") opts.noBuild = true
    else if (token === "--out-dir" && argv[i + 1]) opts.outDir = resolve(argv[++i])
    else if (token.startsWith("--out-dir=")) opts.outDir = resolve(token.slice(10))
    else if (token === "--agent-archive" && argv[i + 1]) opts.agentArchive = resolve(argv[++i])
    else if (token.startsWith("--agent-archive=")) opts.agentArchive = resolve(token.slice(16))
    else if (token === "--node-bin" && argv[i + 1]) opts.nodeBin = resolve(argv[++i])
    else if (token.startsWith("--node-bin=")) opts.nodeBin = resolve(token.slice(11))
    else if (token === "--default-base-url" && argv[i + 1]) opts.defaultBaseUrl = argv[++i]
    else if (token.startsWith("--default-base-url=")) opts.defaultBaseUrl = token.slice(19)
    else if (token === "--default-origin" && argv[i + 1]) opts.defaultOrigin = argv[++i]
    else if (token.startsWith("--default-origin=")) opts.defaultOrigin = token.slice(17)
    else if (token === "--help" || token === "-h") {
      console.log(`用法: node scripts/packaging/package-web.mjs [选项]
  --out-dir <dir>            发布输出目录（默认 release/web）
  --agent-archive <file>     可选：复用已有 harness-agent 压缩包
  --skip-agent               仅输出 workbench-web-app 业务包并更新 manifest.json
  --bundle-node              同步打包便携 Node 运行时（零前置依赖离线安装）
  --node-bin <path>          指定待打包的 Node 可执行文件（默认当前 process.execPath）
  --default-base-url <url>   写入发布脚本默认下载地址（等价 WORKBENCH_PUBLISH_BASE_URL）
  --default-origin <url>     写入发布脚本默认服务地址（等价 WORKBENCH_BUILD_SERVICE_ORIGIN）
  --default-bundle-node      让发布脚本默认强制安装便携 Node（等价 WORKBENCH_DEFAULT_BUNDLE_NODE=1）
  --no-build                 跳过 npm run build`)
      process.exit(0)
    }
  }
  return opts
}

function createZipArchivePOSIX(sourceDir, archivePath) {
  mkdirSync(dirname(archivePath), { recursive: true })
  rmSync(archivePath, { force: true })
  let hasZip = false
  try {
    execFileSync("zip", ["--version"], { stdio: "ignore" })
    hasZip = true
  } catch {
    hasZip = false
  }
  if (hasZip) {
    execFileSync("zip", ["-qr", archivePath, "."], { cwd: sourceDir, stdio: "inherit" })
  } else {
    execFileSync(
      "python3",
      [
        "-c",
        `import pathlib, sys, zipfile
src = pathlib.Path(sys.argv[1]).resolve()
dst = pathlib.Path(sys.argv[2]).resolve()
with zipfile.ZipFile(dst, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for item in sorted(src.rglob("*")):
        zf.write(item, item.relative_to(src).as_posix())`,
        sourceDir,
        archivePath,
      ],
      { stdio: "inherit" },
    )
  }
  return writeSha256File(archivePath)
}

function createTarGzArchive(sourceDir, archivePath) {
  mkdirSync(dirname(archivePath), { recursive: true })
  rmSync(archivePath, { force: true })
  execFileSync("tar", ["-czf", archivePath, "-C", sourceDir, "."], { stdio: "inherit" })
  return writeSha256File(archivePath)
}

function createCrossPlatformAppArchives(sourceDir, outDir, version) {
  const tarPath = join(outDir, `workbench-web-app-${version}.tar.gz`)
  const zipPath = join(outDir, `workbench-web-app-${version}.zip`)
  const tarMeta = createTarGzArchive(sourceDir, tarPath)
  const zipMeta = process.platform === "win32"
    ? createArchiveFromDir(sourceDir, zipPath)
    : createZipArchivePOSIX(sourceDir, zipPath)
  return {
    tarGz: { file: `workbench-web-app-${version}.tar.gz`, sha256: tarMeta.hash, bytes: statSync(tarPath).size },
    zip: { file: `workbench-web-app-${version}.zip`, sha256: zipMeta.hash, bytes: statSync(zipPath).size },
  }
}

function createPortableNodeArchive(nodeBinPath, outDir) {
  const realNode = realpathSync(nodeBinPath)
  const nodeVersion = execFileSync(realNode, ["-v"], { encoding: "utf8" }).trim().replace(/^v/, "")
  const platform = process.platform
  const arch = process.arch
  const platformKey = `${platform}-${arch}`
  const isWin = platform === "win32"

  const stageDir = join(REPO_ROOT, "tmp/package", `node-runtime-${nodeVersion}-${platformKey}`)
  rmSync(stageDir, { recursive: true, force: true })

  if (isWin) {
    mkdirSync(stageDir, { recursive: true })
    copyFileSync(realNode, join(stageDir, "node.exe"))
  } else {
    mkdirSync(join(stageDir, "bin"), { recursive: true })
    const targetNode = join(stageDir, "bin", "node")
    copyFileSync(realNode, targetNode)
    chmodSync(targetNode, 0o755)
  }

  writeFileSync(
    join(stageDir, "runtime-manifest.json"),
    `${JSON.stringify({ nodeVersion, platform, arch, builtAt: new Date().toISOString() }, null, 2)}\n`,
    "utf8",
  )

  const ext = isWin ? "zip" : "tar.gz"
  const fileName = `node-runtime-${nodeVersion}-${platformKey}.${ext}`
  const archivePath = join(outDir, fileName)
  const { hash } = createArchiveFromDir(stageDir, archivePath)
  const bytes = statSync(archivePath).size
  console.log(`[package-web] 已打包便携 Node v${nodeVersion}: ${fileName} (${(bytes / (1024 * 1024)).toFixed(1)} MiB)`)

  return {
    platformKey,
    entry: {
      file: fileName,
      sha256: hash,
      bytes,
      nodeVersion,
    },
  }
}

export async function packageWeb(rawOptions = {}) {
  const opts = {
    outDir: resolve(rawOptions.outDir ?? join(REPO_ROOT, "release/web")),
    agentArchive: rawOptions.agentArchive ? resolve(rawOptions.agentArchive) : "",
    skipAgent: Boolean(rawOptions.skipAgent),
    bundleNode: Boolean(rawOptions.bundleNode),
    defaultBundleNode: Boolean(rawOptions.defaultBundleNode ?? (process.env.WORKBENCH_DEFAULT_BUNDLE_NODE === "1")),
    defaultBaseUrl: validateSafeDefaultUrl(
      rawOptions.defaultBaseUrl ?? process.env.WORKBENCH_PUBLISH_BASE_URL,
      "--default-base-url / WORKBENCH_PUBLISH_BASE_URL",
    ),
    defaultOrigin: validateSafeDefaultUrl(
      rawOptions.defaultOrigin ?? process.env.WORKBENCH_BUILD_SERVICE_ORIGIN,
      "--default-origin / WORKBENCH_BUILD_SERVICE_ORIGIN",
    ),
    nodeBin: rawOptions.nodeBin ? resolve(rawOptions.nodeBin) : process.execPath,
    noBuild: Boolean(rawOptions.noBuild),
  }

  const version = readFileSync(join(REPO_ROOT, "VERSION"), "utf8").trim()
  if (!opts.noBuild) {
    console.log("[package-web] 执行 npm run build...")
    execFileSync("npm", ["run", "build"], { cwd: REPO_ROOT, stdio: "inherit" })
  }

  const clientDist = join(REPO_ROOT, "web/dist/client")
  if (!existsSync(join(clientDist, "index.html"))) {
    throw new Error(`缺少 Web 前端构建产物：${clientDist}`)
  }

  const appStageDir = join(REPO_ROOT, "tmp/package/workbench-web-app")
  rmSync(appStageDir, { recursive: true, force: true })
  mkdirSync(appStageDir, { recursive: true })

  const serverOut = join(appStageDir, "server.mjs")
  console.log("[package-web] 使用 esbuild 生成零 node_modules 单文件 server.mjs...")
  await esbuild({
    entryPoints: [join(REPO_ROOT, "web/src/server/cli.ts")],
    outfile: serverOut,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify: false,
    sourcemap: false,
    banner: {
      js: "import { createRequire as __workbenchCreateRequire } from 'node:module'; const require = __workbenchCreateRequire(import.meta.url);",
    },
  })

  // 保证首行为唯一 shebang（清理 esbuild 自动保留或重复产生的 shebang 行）。
  const rawServer = readFileSync(serverOut, "utf8")
  const normalizedServer = rawServer
    .split(/\r?\n/)
    .filter(line => !line.startsWith("#!"))
    .join("\n")
  writeFileSync(serverOut, `#!/usr/bin/env node\n${normalizedServer}`, "utf8")
  if (process.platform !== "win32") chmodSync(serverOut, 0o755)

  cpSync(clientDist, join(appStageDir, "client"), { recursive: true })
  writeFileSync(
    join(appStageDir, "package.json"),
    `${JSON.stringify({ name: "@workbench/web-app", version, type: "module", private: true }, null, 2)}\n`,
    "utf8",
  )
  writeFileSync(
    join(appStageDir, "app-manifest.json"),
    `${JSON.stringify({ name: "harness-workbench-web", version, builtAt: new Date().toISOString() }, null, 2)}\n`,
    "utf8",
  )

  // 冒烟校验单文件 server.mjs 可以独立启动并正确读取内置版本。
  const smokedVersion = execFileSync(process.execPath, [serverOut, "--version"], { encoding: "utf8" }).trim()
  if (smokedVersion !== version) {
    throw new Error(`server.mjs --version 输出异常：期望 ${version}，实际 ${smokedVersion}`)
  }
  console.log(`[package-web] 单文件 server.mjs 自检通过 (v${smokedVersion})。`)

  mkdirSync(opts.outDir, { recursive: true })
  const webAppArchives = createCrossPlatformAppArchives(appStageDir, opts.outDir, version)
  console.log(
    `[package-web] Web 业务包：${webAppArchives.tarGz.file} (${(webAppArchives.tarGz.bytes / (1024 * 1024)).toFixed(2)} MiB)`,
  )

  const manifestPath = join(opts.outDir, "manifest.json")
  let existingManifest = {}
  if (existsSync(manifestPath)) {
    try {
      existingManifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    } catch {
      existingManifest = {}
    }
  }
  const agents = { ...(existingManifest.agents ?? {}) }
  const nodeRuntimes = { ...(existingManifest.nodeRuntimes ?? {}) }
  const platformKey = `${process.platform}-${process.arch}`

  if (!opts.skipAgent) {
    if (opts.agentArchive) {
      if (!existsSync(opts.agentArchive)) {
        throw new Error(`指定的 --agent-archive 不存在：${opts.agentArchive}`)
      }
      const targetName = opts.agentArchive.split(/[\\/]/).pop()
      const dst = join(opts.outDir, targetName)
      copyFileSync(opts.agentArchive, dst)
      const { hash } = writeSha256File(dst)
      agents[platformKey] = {
        file: targetName,
        sha256: hash,
        bytes: statSync(dst).size,
      }
    } else {
      const builtAgent = await packageAgent({ outDir: opts.outDir })
      if (builtAgent.archivePath && builtAgent.sha256) {
        const fileName = builtAgent.archivePath.split(/[\\/]/).pop()
        agents[platformKey] = {
          file: fileName,
          sha256: builtAgent.sha256,
          bytes: statSync(builtAgent.archivePath).size,
          pythonVersion: builtAgent.pythonVersion,
        }
      }
    }
  }

  if (opts.bundleNode) {
    const portable = createPortableNodeArchive(opts.nodeBin, opts.outDir)
    nodeRuntimes[portable.platformKey] = portable.entry
  }

  const nextManifest = {
    version,
    updatedAt: new Date().toISOString(),
    webApp: webAppArchives,
    agents,
    nodeRuntimes,
  }
  writeFileSync(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`, "utf8")

  renderInstallerScripts(opts.outDir, {
    defaultBaseUrl: opts.defaultBaseUrl,
    defaultOrigin: opts.defaultOrigin,
    defaultBundleNode: opts.defaultBundleNode,
  })

  console.log(`[package-web] 已生成发布目录：${opts.outDir}`)
  if (opts.defaultBaseUrl || opts.defaultOrigin || opts.defaultBundleNode) {
    console.log(
      `[package-web] 已注入安装脚本默认配置：baseUrl=${opts.defaultBaseUrl || "(未设置)"} origin=${opts.defaultOrigin || "(未设置)"} bundleNode=${opts.defaultBundleNode}`,
    )
    if (opts.defaultBaseUrl) {
      console.log(`  macOS/Linux 一行安装：curl -fsSL ${opts.defaultBaseUrl}/install.sh | sh`)
      console.log(`  Windows     一行安装：irm ${opts.defaultBaseUrl}/install.ps1 | iex`)
    }
  }
  return { version, outDir: opts.outDir, manifestPath, manifest: nextManifest }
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
  packageWeb(opts).catch(error => {
    console.error(`[package-web] 失败：${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
