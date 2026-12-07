/**
 * 架构依赖边界与已退役路径防回流检查：
 * 已退役路径禁止回流 → 根 7-workspace 清单/锁 → 包依赖矩阵与子入口 → `desktop/src/{renderer,shared,preload}`、`web/src/{client,server}` 与 `local-core` 隔离 → 零特定 Agent 硬编码。
 */
import assert from "node:assert/strict"
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { builtinModules } from "node:module"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

const allowed = {
  "packages/collaboration-client": [],
  "packages/acp-runtime": [],
  "packages/harness-acp": ["@workbench/acp-runtime"],
  "packages/local-core": ["@workbench/acp-runtime"],
  "packages/workbench-ui": ["@workbench/acp-runtime", "@workbench/local-core"],
  "web": ["@workbench/acp-runtime", "@workbench/harness-acp", "@workbench/local-core", "@workbench/workbench-ui"],
  "desktop": ["@workbench/collaboration-client", "@workbench/acp-runtime", "@workbench/harness-acp", "@workbench/local-core", "@workbench/workbench-ui"],
}

const forbidden = /(?:@za38\/|@opentui\/|bun-ffi-structs|react-devtools-core|za38-agent|deepagents|@workbench\/contracts|@workbench\/ui|@workbench\/project-service|@workbench\/harness-provider|@workbench\/pi-provider|@workbench\/qwen-provider)/
const acpAgentHardcoding = /(?:@workbench\/harness-acp|\bharness[-_]agent\b|\bharnessCode\b|\bpi-acp\b|\bqwen-acp\b)/i

const retiredPaths = [
  "apps",
  "services",
  "examples",
  "packages/workbench-contracts",
  "desktop/src/ui",
  "packages/project-service",
  "packages/providers",
  "packages/agent",
  "packages/cli",
  "packages/protocol",
  "packages/runner-core",
  "apps/runner",
  "third_party",
  "patches",
  "scripts/install",
  "scripts/dependencies",
  "scripts/e2e-pty.py",
  "scripts/workbench/run-runner-host-smoke.mjs",
]

/** Git 删除源码后本地工作区可能残留被 `.gitignore` 忽略的历史构建或缓存目录，不视为源码回流。 */
const ignoredRetiredEntries = new Set([
  "node_modules",
  "dist",
  "out",
  "target",
  "__pycache__",
  ".venv",
  ".pytest_cache",
  ".ruff_cache",
  ".publish",
  ".test-tree-sitter",
  ".claude",
  ".DS_Store",
])

const toPosix = value => value.replaceAll("\\", "/")

async function hasNonIgnoredRetiredContent(targetPath) {
  let stats
  try {
    stats = await lstat(targetPath)
  } catch (error) {
    if (error?.code === "ENOENT") return false
    throw error
  }
  if (!stats.isDirectory()) return true
  for (const entry of await readdir(targetPath, { withFileTypes: true })) {
    if (ignoredRetiredEntries.has(entry.name)) continue
    if (!entry.isDirectory()) return true
    if (await hasNonIgnoredRetiredContent(join(targetPath, entry.name))) return true
  }
  return false
}

function validateRetiredPaths(existingPaths) {
  for (const retiredPath of retiredPaths) {
    if (existingPaths.has(retiredPath)) throw new Error(`禁止回流已退役路径: ${retiredPath}`)
  }
}

const builtins = new Set(builtinModules.flatMap(name => [name, `node:${name}`]))
/** node: 前缀在 Node 新版本中可能尚未进入 builtinModules（如 node:sqlite）；仍按内建处理。 */
const isBuiltin = specifier => builtins.has(specifier) || specifier.startsWith("node:")
const inside = (path, base) => { const rel = relative(base, path); return !rel.startsWith("..") && !isAbsolute(rel) }
const loadJson = async path => JSON.parse(await readFile(path, "utf8"))

/** 入口检查使用目标包 exports 的实际声明，支持显式子入口及声明的通配入口。 */
function publicEntry(exports, entry) {
  if (typeof exports === "string" || Array.isArray(exports)) return entry === "."
  if (!exports || typeof exports !== "object") return false
  const keys = Object.keys(exports)
  if (!keys.some(key => key.startsWith("."))) return entry === "."
  return keys.some(key => {
    if (exports[key] === null) return false
    if (!key.includes("*")) return key === entry
    const [start, end] = key.split("*")
    return entry.startsWith(start) && entry.endsWith(end) && entry.length >= start.length + end.length
  })
}

function validateImport(specifier, file, owner, packages, typeOnly = false) {
  if (forbidden.test(specifier)) throw new Error("禁止已退役产品、包名或可选 Harness 内核依赖")
  const relFile = toPosix(relative(owner.directory, file))
  const inMain = relFile.startsWith("src/main/")
  const inLocalCore = owner.path === "packages/local-core" && relFile.startsWith("src/")
  const inLocalCoreContracts = inLocalCore && relFile.startsWith("src/contracts/")
  const inPublicUi = owner.path === "packages/workbench-ui" && relFile.startsWith("src/")
  const inUiContracts = inPublicUi && relFile.startsWith("src/contracts/")
  const inWebClient = owner.path === "web" && relFile.startsWith("src/client/")
  const inWebServer = owner.path === "web" && relFile.startsWith("src/server/")
  const inRenderer = relFile.startsWith("src/renderer/")
  const inShared = relFile.startsWith("src/shared/")
  const inPreload = relFile.startsWith("src/preload/")
  const isDesktopBrowserLayer = owner.path === "desktop" && (inRenderer || inShared)
  const isDesktopNonMainRuntime = owner.path === "desktop" && (inRenderer || inShared || inPreload)

  if (inPublicUi && /\.css(?:$|[?#])/.test(specifier)) {
    throw new Error("workbench-ui 的样式由应用入口加载")
  }
  if (inUiContracts && !specifier.startsWith(".")) {
    throw new Error("workbench-ui/contracts 只允许本目录的纯数据")
  }
  if (specifier.startsWith(".") || isAbsolute(specifier)) {
    const resolvedTarget = resolve(dirname(file), specifier)
    if (!inside(resolvedTarget, owner.directory)) throw new Error("跨包相对路径必须改用公开入口")
    const relTarget = toPosix(relative(owner.directory, resolvedTarget))
    if (inUiContracts && !inside(resolvedTarget, join(owner.directory, "src/contracts"))) {
      throw new Error("workbench-ui/contracts 禁止访问视图与宿主代码")
    }
    if (inPublicUi && !inside(resolvedTarget, join(owner.directory, "src"))) {
      throw new Error("workbench-ui/src 禁止访问构建脚本与测试")
    }
    if (inWebClient && (relTarget.startsWith("src/server/") || relTarget === "src/server")) {
      throw new Error("web/src/client 严禁导入服务端代码")
    }
    if (inWebServer && (relTarget.startsWith("src/client/") || relTarget === "src/client")) {
      throw new Error("web/src/server 严禁导入前端页面代码")
    }
    if (inLocalCoreContracts && !inside(resolvedTarget, join(owner.directory, "src/contracts"))) {
      throw new Error("local-core/contracts 禁止访问引擎实现层")
    }
    if (owner.path === "desktop") {
      if (isDesktopBrowserLayer && (relTarget.startsWith("src/main/") || relTarget === "src/main" || relTarget.startsWith("src/preload/") || relTarget === "src/preload")) {
        throw new Error("desktop/src/{renderer,shared} 严禁导入 main 或 preload")
      }
      if (inPreload && (relTarget.startsWith("src/main/") || relTarget === "src/main")) {
        throw new Error("desktop/src/preload 严禁直接导入 main")
      }
    }
    return
  }

  if (specifier.startsWith("#")) throw new Error("不允许用 package imports 别名绕过边界")

  const isPureTypesFile =
    (owner.path === "packages/collaboration-client" && relFile.startsWith("src/types/"))
    || (owner.path === "packages/acp-runtime" && (relFile === "src/types.ts" || relFile === "src/descriptor.ts"))
    || inLocalCoreContracts

  if (specifier === "electron" && owner.path !== "desktop") {
    throw new Error(`${owner.path} 禁止依赖 electron`)
  }
  if (specifier === "electron" && isDesktopBrowserLayer) {
    throw new Error("desktop/src/{renderer,shared} 不能访问 Electron")
  }
  if ((specifier === "react" || specifier === "react-dom") && (inLocalCore || inWebServer)) {
    throw new Error(`${owner.path} 服务端/核心引擎禁止依赖 ${specifier}`)
  }
  if (isBuiltin(specifier) && (isPureTypesFile || isDesktopBrowserLayer || inPublicUi || inWebClient)) {
    throw new Error("纯类型入口及 UI/WebClient/Renderer/Shared 不能访问 Node 内置模块")
  }
  if (isBuiltin(specifier)) return

  const name = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0]
  if (owner.path === "packages/workbench-ui" && name === owner.manifest.name && relFile.startsWith("tests/")) {
    const suffix = specifier.slice(name.length)
    if (!publicEntry(owner.manifest.exports, suffix ? `.${suffix}` : ".")) throw new Error(`未声明公开入口 ${specifier}`)
    return
  }
  const declarations = { ...owner.manifest.dependencies, ...owner.manifest.devDependencies, ...owner.manifest.peerDependencies }
  if (!(name in declarations)) throw new Error(`未声明依赖 ${name}`)

  const target = packages.get(name)
  if (target) {
    const suffix = specifier.slice(name.length)
    const entry = suffix ? `.${suffix}` : "."
    if (!publicEntry(target.manifest.exports, entry)) throw new Error(`未声明公开入口 ${specifier}`)
    if (!allowed[owner.path].includes(name)) throw new Error(`禁止反向依赖 ${name}`)
    if (inLocalCoreContracts && (name !== "@workbench/acp-runtime" || entry !== "./types" || !typeOnly)) {
      throw new Error("local-core/contracts 仅可引用 @workbench/acp-runtime/types 纯类型")
    }
    if (inPublicUi && name === "@workbench/acp-runtime"
        && (entry !== "./types" || !typeOnly || !/^src\/(?:acp|session|personal)\//.test(relFile))) {
      throw new Error("workbench-ui 的 acp、session 和 personal 仅可从 ACP /types 导入类型")
    }
    if (inPublicUi && name === "@workbench/local-core" && entry !== "./contracts") {
      throw new Error("workbench-ui 只允许使用 @workbench/local-core/contracts")
    }
    if (inWebClient) {
      if (name === "@workbench/harness-acp") {
        throw new Error("@workbench/harness-acp 只能在 web/src/server 装配")
      }
      if (name === "@workbench/local-core" && entry !== "./contracts") {
        throw new Error("web/src/client 只允许使用 @workbench/local-core/contracts")
      }
      if (name === "@workbench/acp-runtime" && entry !== "./types") {
        throw new Error("@workbench/acp-runtime 在 web/src/client 仅允许使用 ./types")
      }
    }
    if (owner.path === "desktop" && (inMain || inPreload || inShared)
        && name === "@workbench/workbench-ui" && entry !== "./contracts") {
      throw new Error("desktop 主进程、preload 与共享层只允许使用 workbench-ui/contracts")
    }
    if (isDesktopNonMainRuntime) {
      if (name === "@workbench/harness-acp") {
        throw new Error(`${name} 只能在桌面主进程装配`)
      }
      if (name === "@workbench/local-core" && entry !== "./contracts") {
        throw new Error("@workbench/local-core 在桌面非主进程层仅允许使用 @workbench/local-core/contracts")
      }
      if ((name === "@workbench/acp-runtime" || name === "@workbench/collaboration-client") && entry !== "./types") {
        throw new Error(`${name} 在非主进程层仅允许使用 ${name}/types`)
      }
    }
  }
}

async function files(directory) {
  const result = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (["node_modules", "dist", "out"].includes(entry.name)) continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) result.push(...await files(path))
    else if (/\.(?:[cm]?[jt]sx?)$/.test(entry.name)) result.push(path)
  }
  return result
}

const desktopGlobals = new Set([
  "workbench", "collaboration", "collaborationApps", "localExecution", "localConversations",
  "projectConversations", "localDirectory", "projectUpdates", "inbox", "workbenchContext",
  "knowledgeDrafts", "teamAssets", "attachments", "search", "personal", "organization",
])
const browserGlobals = new Set(["window", "document", "navigator", "self", "Worker", "HTMLElement", "Element", "Node", "File", "Blob"])

function checkUiGlobals(node, source, contracts) {
  const fail = message => {
    throw new Error(`${relative(root, source.fileName)}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${message}`)
  }
  if (contracts && ts.isIdentifier(node) && browserGlobals.has(node.text)
      && (!node.parent || node.parent.name !== node || ts.isTypeReferenceNode(node.parent))) {
    fail("workbench-ui/contracts 禁止 DOM 和浏览器全局对象")
  }
  if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      && ["window", "globalThis", "self"].includes(node.expression.getText(source))) {
    const property = ts.isPropertyAccessExpression(node) ? node.name.text
      : ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : null
    if (desktopGlobals.has(property)) fail("workbench-ui 通过 props 接收宿主能力")
  }
}

/** 检查失败会携带文件和行号，供开发者直接定位。 */
async function check() {
  const existingRetired = new Set()
  for (const retiredPath of retiredPaths) {
    if (await hasNonIgnoredRetiredContent(join(root, retiredPath))) existingRetired.add(retiredPath)
  }
  validateRetiredPaths(existingRetired)

  const manifest = await loadJson(join(root, "package.json"))
  assert.deepEqual(manifest.workspaces, Object.keys(allowed), "根 workspace 必须是七个显式目录")

  const packages = new Map()
  for (const path of manifest.workspaces) {
    const entry = { path, directory: join(root, path), manifest: await loadJson(join(root, path, "package.json")) }
    packages.set(entry.manifest.name, entry)
  }

  for (const owner of packages.values()) {
    const dependencies = { ...owner.manifest.dependencies, ...owner.manifest.devDependencies, ...owner.manifest.peerDependencies, ...owner.manifest.optionalDependencies }
    for (const name of Object.keys(dependencies)) {
      if (forbidden.test(name) || String(dependencies[name]).startsWith("file:")) throw new Error(`${owner.path}: 禁止依赖 ${name}`)
      if (packages.has(name) && !allowed[owner.path].includes(name)) throw new Error(`${owner.path}: 禁止反向依赖 ${name}`)
    }
    function validateExports(value) {
      if (typeof value === "string" && (!value.startsWith("./") || !inside(resolve(owner.directory, value), owner.directory))) throw new Error(`${owner.path}: exports 不能指向包外`)
      if (value && typeof value === "object") for (const child of Object.values(value)) validateExports(child)
    }
    validateExports(owner.manifest.exports)
    if (owner.manifest.imports) throw new Error(`${owner.path}: 不允许 package imports 别名`)

    const config = await loadJson(join(owner.directory, "tsconfig.json"))
    for (const targets of Object.values(config.compilerOptions?.paths ?? {})) {
      if (targets.some(target => !inside(resolve(owner.directory, config.compilerOptions?.baseUrl ?? ".", target), owner.directory))) throw new Error(`${owner.path}: 路径映射跨包`)
    }

    for (const file of await files(owner.directory)) {
      const content = await readFile(file, "utf8")
      const relFile = toPosix(relative(owner.directory, file))
      if (owner.path === "packages/acp-runtime" && relFile.startsWith("src/")) {
        const match = acpAgentHardcoding.exec(content)
        if (match) throw new Error(`${relative(root, file)}: packages/acp-runtime 禁止硬编码特定 Agent 标识 (${match[0]})`)
      }
      const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true)
      function visit(node) {
        let specifier
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) specifier = node.moduleSpecifier.text
        if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
          specifier = node.argument.literal.text
        }
        if (owner.path === "packages/workbench-ui" && relFile.startsWith("src/")) {
          checkUiGlobals(node, source, relFile.startsWith("src/contracts/"))
        }
        if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === "require")) {
          if (node.arguments.length !== 1 || !ts.isStringLiteralLike(node.arguments[0])) throw new Error(`${relative(root, file)}: 禁止不可静态确定的模块加载`)
          specifier = node.arguments[0].text
        }
        // 构建 alias 会改变真实模块解析，当前基础工程不允许额外设置。
        if (ts.isPropertyAssignment(node) && node.name.getText(source) === "alias") throw new Error(`${relative(root, file)}: 禁止构建 alias 绕过包导出`)
        if (specifier) {
          const typeOnly = ts.isImportTypeNode(node)
            || (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly)
            || (ts.isExportDeclaration(node) && node.isTypeOnly)
          try { validateImport(specifier, file, owner, packages, typeOnly) }
          catch (error) { throw new Error(`${relative(root, file)}:${source.getLineAndCharacterOfPosition(node.pos).line + 1}: ${error.message}`) }
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
  }

  const lock = await loadJson(join(root, "package-lock.json"))
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (entry.extraneous) throw new Error(`锁文件包含多余未声明节点: ${path}`)
    if (forbidden.test(path) || (entry.link && !manifest.workspaces.includes(entry.resolved))) throw new Error(`锁文件包含旧/未知依赖: ${path}`)
    if (entry.resolved && !entry.link && !entry.resolved.startsWith("https://registry.npmjs.org/")) throw new Error(`锁文件包含非公开源制品: ${path}`)
  }
  console.log(`依赖边界通过：${packages.size} 个 workspace；锁文件、公开入口、desktop 子层隔离与退役路径已检查。`)
}

async function selfCheck() {
  const packages = new Map([
    ["@workbench/collaboration-client", { manifest: { exports: { ".": "./dist/index.js", "./types": "./dist/types/index.js" } } }],
    ["@workbench/acp-runtime", { manifest: { exports: { ".": "./dist/index.js", "./types": "./dist/types.js" } } }],
    ["@workbench/local-core", { manifest: { exports: { ".": "./dist/index.js", "./contracts": "./dist/contracts/index.js" } } }],
    ["@workbench/workbench-ui", { manifest: { exports: { ".": "./dist/index.js", "./contracts": "./dist/contracts/index.js", "./session": "./dist/session/index.js", "./personal": "./dist/personal/index.js", "./styles.css": "./dist/styles.css" } } }],
    ["@workbench/harness-acp", { manifest: { exports: { ".": "./dist/index.js" } } }],
  ])

  const collabClient = {
    path: "packages/collaboration-client",
    directory: "/project/packages/collaboration-client",
    manifest: { name: "@workbench/collaboration-client", dependencies: { ajv: "8.20.0" } },
  }
  validateImport("node:fs", "/project/packages/collaboration-client/src/collaboration-client.ts", collabClient, packages)
  assert.throws(() => validateImport("node:fs", "/project/packages/collaboration-client/src/types/identity.ts", collabClient, packages))
  assert.throws(() => validateImport("electron", "/project/packages/collaboration-client/src/index.ts", collabClient, packages))

  const acpRuntime = {
    path: "packages/acp-runtime",
    directory: "/project/packages/acp-runtime",
    manifest: { name: "@workbench/acp-runtime", dependencies: { "@agentclientprotocol/sdk": "0.25.1" } },
  }
  validateImport("node:child_process", "/project/packages/acp-runtime/src/session.ts", acpRuntime, packages)
  assert.throws(() => validateImport("node:child_process", "/project/packages/acp-runtime/src/types.ts", acpRuntime, packages))
  assert.throws(() => validateImport("node:fs", "/project/packages/acp-runtime/src/descriptor.ts", acpRuntime, packages))
  assert.throws(() => validateImport("electron", "/project/packages/acp-runtime/src/index.ts", acpRuntime, packages))

  const localCore = {
    path: "packages/local-core",
    directory: "/project/packages/local-core",
    manifest: { name: "@workbench/local-core", dependencies: { "@workbench/acp-runtime": "0.2.0", ajv: "8.20.0" } },
  }
  validateImport("@workbench/acp-runtime", "/project/packages/local-core/src/execution/local-acp-host.ts", localCore, packages)
  validateImport("@workbench/acp-runtime/types", "/project/packages/local-core/src/contracts/local-execution.ts", localCore, packages, true)
  assert.throws(() => validateImport("node:fs", "/project/packages/local-core/src/contracts/result.ts", localCore, packages))
  assert.throws(() => validateImport("@workbench/collaboration-client", "/project/packages/local-core/src/index.ts", localCore, packages))
  assert.throws(() => validateImport("electron", "/project/packages/local-core/src/index.ts", localCore, packages))
  assert.throws(() => validateImport("@workbench/harness-acp", "/project/packages/local-core/src/index.ts", localCore, packages))

  const harnessAcp = {
    path: "packages/harness-acp",
    directory: "/project/packages/harness-acp",
    manifest: { name: "@workbench/harness-acp", dependencies: { "@workbench/acp-runtime": "0.2.0", "@workbench/collaboration-client": "0.2.0" } },
  }
  validateImport("@workbench/acp-runtime", "/project/packages/harness-acp/src/index.ts", harnessAcp, packages)
  assert.throws(() => validateImport("@workbench/collaboration-client", "/project/packages/harness-acp/src/index.ts", harnessAcp, packages))
  assert.throws(() => validateImport("electron", "/project/packages/harness-acp/src/index.ts", harnessAcp, packages))
  assert.throws(() => validateImport("@workbench/contracts", "/project/packages/harness-acp/src/index.ts", harnessAcp, packages))
  assert.throws(() => validateImport("../../acp-runtime/src/index.js", "/project/packages/harness-acp/src/index.ts", harnessAcp, packages))

  const ui = {
    path: "packages/workbench-ui",
    directory: "/project/packages/workbench-ui",
    manifest: { dependencies: { "@workbench/acp-runtime": "0.2.0", "@workbench/local-core": "0.2.0", react: "^19.0.0" } },
  }
  const uiSource = join(ui.directory, "src/acp/index.ts")
  const uiPersonal = join(ui.directory, "src/personal/index.ts")
  const contracts = join(ui.directory, "src/contracts/index.ts")
  validateImport("@workbench/acp-runtime/types", uiSource, ui, packages, true)
  validateImport("@workbench/local-core/contracts", uiPersonal, ui, packages)
  assert.throws(() => validateImport("@workbench/local-core", uiPersonal, ui, packages))
  assert.throws(() => validateImport("@workbench/acp-runtime/types", uiSource, ui, packages))
  assert.throws(() => validateImport("@workbench/acp-runtime/types", join(ui.directory, "src/common/index.ts"), ui, packages, true))
  validateImport("./draft.js", contracts, ui, packages)
  for (const dependency of ["electron", "fs/promises", "node:sqlite", "@workbench/acp-runtime",
    "@workbench/harness-acp", "@workbench/collaboration-client/types", "./styles.css", "./styles.css?inline"]) {
    assert.throws(() => validateImport(dependency, uiSource, ui, packages), undefined, dependency)
  }
  for (const dependency of ["react", "react-dom", "@tabler/icons-react", "shiki", "marked",
    "../conversation/index.js", "@workbench/acp-runtime/types"]) {
    assert.throws(() => validateImport(dependency, contracts, ui, packages), undefined, dependency)
  }
  for (const [code, inContracts] of [["window.workbench", false], ['globalThis["localExecution"]', false], ["window.organization", false],
    ["document.createElement(x)", true], ["type T = HTMLElement", true]]) {
    const source = ts.createSourceFile("src.ts", code, ts.ScriptTarget.Latest, true)
    const checkGlobal = node => { checkUiGlobals(node, source, inContracts); ts.forEachChild(node, checkGlobal) }
    assert.throws(() => checkGlobal(source))
  }

  const desktop = {
    path: "desktop",
    directory: "/project/desktop",
    manifest: {
      name: "@workbench/desktop",
      dependencies: {
        "@workbench/collaboration-client": "0.2.0",
        "@workbench/acp-runtime": "0.2.0",
        "@workbench/harness-acp": "0.2.0",
        "@workbench/local-core": "0.2.0",
        "@workbench/workbench-ui": "0.2.0",
      },
      devDependencies: {
        electron: "42.3.0",
      },
    },
  }
  // 主进程可访问三层运行时根入口与 @workbench/local-core
  for (const pkg of ["@workbench/collaboration-client", "@workbench/acp-runtime", "@workbench/harness-acp", "@workbench/local-core"]) {
    validateImport(pkg, "/project/desktop/src/main/local-acp-host.ts", desktop, packages)
  }
  // 渲染与共享层保持宿主隔离，preload 保留 Electron 接口。
  validateImport("@workbench/collaboration-client/types", "/project/desktop/src/renderer/features/identity/identity-panel.tsx", desktop, packages)
  validateImport("@workbench/acp-runtime/types", "/project/desktop/src/renderer/features/session/contracts.ts", desktop, packages)
  validateImport("@workbench/acp-runtime/types", "/project/desktop/src/shared/local-execution-host.ts", desktop, packages)
  validateImport("@workbench/local-core/contracts", "/project/desktop/src/shared/local-execution-host.ts", desktop, packages)
  validateImport("@workbench/workbench-ui/personal", "/project/desktop/src/renderer/desktop-workbench.tsx", desktop, packages)
  validateImport("electron", "/project/desktop/src/preload/index.ts", desktop, packages)

  for (const file of [
    "/project/desktop/src/renderer/desktop-workbench.tsx",
    "/project/desktop/src/shared/desktop-host.ts",
  ]) {
    assert.throws(() => validateImport("node:fs", file, desktop, packages), undefined, `node:fs -> ${file}`)
    assert.throws(() => validateImport("electron", file, desktop, packages), undefined, `electron -> ${file}`)
    assert.throws(() => validateImport("../main/index.js", file, desktop, packages), undefined, `main -> ${file}`)
    assert.throws(() => validateImport("@workbench/collaboration-client", file, desktop, packages), undefined, `collab -> ${file}`)
    assert.throws(() => validateImport("@workbench/acp-runtime", file, desktop, packages), undefined, `acp -> ${file}`)
    assert.throws(() => validateImport("@workbench/harness-acp", file, desktop, packages), undefined, `harness -> ${file}`)
    assert.throws(() => validateImport("@workbench/local-core", file, desktop, packages), undefined, `local-core -> ${file}`)
  }

  const webApp = {
    path: "web",
    directory: "/project/web",
    manifest: {
      name: "@workbench/web",
      dependencies: {
        "@workbench/acp-runtime": "0.2.0",
        "@workbench/harness-acp": "0.2.0",
        "@workbench/local-core": "0.2.0",
        "@workbench/workbench-ui": "0.2.0",
        react: "19.3.0",
      },
    },
  }
  validateImport("@workbench/local-core", "/project/web/src/server/http-server.ts", webApp, packages)
  validateImport("@workbench/harness-acp", "/project/web/src/server/http-server.ts", webApp, packages)
  validateImport("@workbench/workbench-ui/personal", "/project/web/src/client/main.tsx", webApp, packages)
  validateImport("@workbench/local-core/contracts", "/project/web/src/client/web-transport.ts", webApp, packages)
  assert.throws(() => validateImport("node:fs", "/project/web/src/client/main.tsx", webApp, packages))
  assert.throws(() => validateImport("@workbench/local-core", "/project/web/src/client/main.tsx", webApp, packages))
  assert.throws(() => validateImport("@workbench/harness-acp", "/project/web/src/client/main.tsx", webApp, packages))
  assert.throws(() => validateImport("../server/http-server.js", "/project/web/src/client/main.tsx", webApp, packages))
  assert.throws(() => validateImport("../client/main.js", "/project/web/src/server/http-server.ts", webApp, packages))
  assert.throws(() => validateImport("@workbench/collaboration-client", "/project/web/src/server/http-server.ts", webApp, packages))
  assert.throws(() => validateImport("../main/index.js", "/project/desktop/src/preload/index.ts", desktop, packages))
  assert.throws(() => validateImport("@workbench/acp-runtime", "/project/desktop/src/preload/local-execution-api.ts", desktop, packages))

  for (const layer of ["main", "preload", "shared"]) {
    const file = `/project/desktop/src/${layer}/index.ts`
    validateImport("@workbench/workbench-ui/contracts", file, desktop, packages)
    for (const dependency of ["@workbench/workbench-ui", "@workbench/workbench-ui/session"]) {
      assert.throws(() => validateImport(dependency, file, desktop, packages))
    }
  }
  validateImport("@workbench/workbench-ui/session", "/project/desktop/src/renderer/main.tsx", desktop, packages)

  assert.equal(publicEntry({ "./types": "./dist/types.js", ".": "./dist/index.js" }, "./types"), true)
  assert.equal(publicEntry({ ".": "./dist/index.js" }, "./private"), false)
  validateRetiredPaths(new Set())
  for (const legacy of ["apps", "services", "examples", "desktop/src/ui", "packages/workbench-contracts", "packages/providers", "packages/agent"]) {
    assert.throws(() => validateRetiredPaths(new Set([legacy])), /禁止回流已退役路径/, legacy)
  }

  const tempDir = await mkdtemp(join(tmpdir(), "workbench-retired-check-"))
  try {
    const ignoredOnlyDir = join(tempDir, "ignored-only")
    await mkdir(join(ignoredOnlyDir, "node_modules"), { recursive: true })
    await mkdir(join(ignoredOnlyDir, "dist"), { recursive: true })
    await mkdir(join(ignoredOnlyDir, "target"), { recursive: true })
    await mkdir(join(ignoredOnlyDir, ".ruff_cache"), { recursive: true })
    await writeFile(join(ignoredOnlyDir, "dist", "index.js"), "", "utf8")
    await writeFile(join(ignoredOnlyDir, "target", "app.jar"), "", "utf8")
    await writeFile(join(ignoredOnlyDir, ".ruff_cache", "tag"), "", "utf8")
    assert.equal(await hasNonIgnoredRetiredContent(ignoredOnlyDir), false)
    await writeFile(join(ignoredOnlyDir, "package.json"), "{}", "utf8")
    assert.equal(await hasNonIgnoredRetiredContent(ignoredOnlyDir), true)
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
  console.log("边界夹具通过：7-workspace 依赖矩阵、web/desktop/local-core 内部隔离、纯类型隔离与全部退役路径回流检查均正确。")
}

await check()
if (process.argv.includes("--self-check")) await selfCheck()
