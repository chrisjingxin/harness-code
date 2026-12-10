/**
 * Phase 2 代码臃肿、重复与死代码可达性审计脚本（只读分析，输出可复现量化报告）。
 */
import { createHash } from "node:crypto"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { basename, dirname, extname, join, normalize, relative, resolve } from "node:path"

const root = resolve(dirname(new URL(import.meta.url).pathname), "../..")
const SKIP = new Set(["node_modules", "dist", "build", "target", ".git", ".venv", "__pycache__", "out", ".pytest_cache", ".codegraph"])

function walkFiles(dir, exts) {
  const out = []
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (SKIP.has(e.name)) continue
    const full = join(dir, e.name)
    if (e.isDirectory()) out.push(...walkFiles(full, exts))
    else if (exts.has(extname(e.name))) out.push(full)
  }
  return out
}

function countLines(filePath) {
  const buf = readFileSync(filePath)
  let n = 0
  for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n += 1
  return n
}

const TS_EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"])
const PY_EXTS = new Set([".py"])

// 1. LOC 分布统计
const workspaces = [
  "packages/collaboration-client",
  "packages/acp-runtime",
  "packages/harness-acp",
  "packages/local-core",
  "packages/workbench-ui",
  "web",
  "desktop",
]

let totalProdTsLoc = 0
let totalTestTsLoc = 0
const wsStats = []
for (const ws of workspaces) {
  const srcFiles = walkFiles(join(root, ws, "src"), TS_EXTS).filter(f => !f.endsWith(".d.ts"))
  const testFiles = walkFiles(join(root, ws, "tests"), TS_EXTS)
  const srcLoc = srcFiles.reduce((s, f) => s + countLines(f), 0)
  const testLoc = testFiles.reduce((s, f) => s + countLines(f), 0)
  totalProdTsLoc += srcLoc
  totalTestTsLoc += testLoc
  wsStats.push({ ws, srcFiles: srcFiles.length, srcLoc, testFiles: testFiles.length, testLoc })
}

const agentProdFiles = walkFiles(join(root, "agent/harness_agent"), PY_EXTS)
const agentProdLoc = agentProdFiles.reduce((s, f) => s + countLines(f), 0)
const agentTestFiles = walkFiles(join(root, "agent/tests"), PY_EXTS)
const agentTestLoc = agentTestFiles.reduce((s, f) => s + countLines(f), 0)
const previewDocsLoc = walkFiles(join(root, "docs/developer/previews"), new Set([".ts", ".tsx", ".js", ".mjs", ".css", ".html"]))
  .reduce((s, f) => s + countLines(f), 0)

// 2. 构建 TS 生产导入可达性图
const prodFiles = new Set()
for (const ws of workspaces) {
  for (const f of walkFiles(join(root, ws, "src"), new Set([".ts", ".tsx"]))) {
    if (!f.endsWith(".d.ts")) prodFiles.add(normalize(f))
  }
}

const importRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|new\s+URL\(\s*['"]([^'"]+)['"]/g
function resolveRel(src, spec) {
  if (!spec || !spec.startsWith(".")) return null
  const base = normalize(join(dirname(src), spec))
  const cands = []
  if (base.endsWith(".js")) {
    const stem = base.slice(0, -3)
    cands.push(`${stem}.ts`, `${stem}.tsx`, join(stem, "index.ts"), join(stem, "index.tsx"))
  } else if (base.endsWith(".jsx")) {
    const stem = base.slice(0, -4)
    cands.push(`${stem}.tsx`, `${stem}.ts`)
  } else {
    cands.push(base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx"))
  }
  return cands.find(c => prodFiles.has(c)) ?? null
}

const adj = new Map()
for (const f of prodFiles) {
  const txt = readFileSync(f, "utf8")
  const targets = new Set()
  for (const m of txt.matchAll(importRe)) {
    const tgt = resolveRel(f, m[1] || m[2] || m[3])
    if (tgt) targets.add(tgt)
  }
  adj.set(f, targets)
}

const roots = new Set([
  join(root, "desktop/src/main/index.ts"),
  join(root, "desktop/src/preload/index.ts"),
  join(root, "desktop/src/renderer/main.tsx"),
  join(root, "web/src/server/cli.ts"),
  join(root, "web/src/server/index.ts"),
  join(root, "web/src/client/main.tsx"),
])
for (const ws of workspaces.slice(0, 5)) {
  const pj = JSON.parse(readFileSync(join(root, ws, "package.json"), "utf8"))
  const walkExp = v => {
    if (typeof v === "string" && v.startsWith("./dist/") && v.endsWith(".js")) {
      const stem = join(root, ws, "src", v.slice("./dist/".length, -3))
      for (const ext of [".ts", ".tsx"]) {
        const p = normalize(stem + ext)
        if (prodFiles.has(p)) roots.add(p)
      }
    } else if (v && typeof v === "object") {
      for (const x of Object.values(v)) walkExp(x)
    }
  }
  walkExp(pj.exports ?? {})
}

// Electron-vite worker entrypoints & Web worker
const evCfg = readFileSync(join(root, "desktop/electron.vite.config.ts"), "utf8")
for (const m of evCfg.matchAll(/resolve\(['"]([^'"]+)['"]\)/g)) {
  const p = normalize(join(root, "desktop", m[1]))
  if (prodFiles.has(p)) roots.add(p)
}
const syntaxLoader = join(root, "packages/workbench-ui/src/rendering/syntax/language-loader.ts")
const syntaxWorker = join(root, "packages/workbench-ui/src/rendering/syntax/worker.ts")
if (prodFiles.has(syntaxLoader)) roots.add(syntaxLoader)
if (prodFiles.has(syntaxWorker)) roots.add(syntaxWorker)

const reachable = new Set()
const queue = [...roots].filter(r => prodFiles.has(r))
while (queue.length > 0) {
  const cur = queue.pop()
  if (reachable.has(cur)) continue
  reachable.add(cur)
  for (const nxt of adj.get(cur) ?? []) {
    if (!reachable.has(nxt)) queue.push(nxt)
  }
}

const unreachable = [...prodFiles].filter(f => !reachable.has(f)).sort()
const previewEntries = new Set(unreachable.filter(f => f.includes("-preview/")))
const trueDeadFiles = unreachable.filter(f => !previewEntries.has(f))

// 3. 完全重复文件检测
const byHash = new Map()
for (const f of prodFiles) {
  const bytes = readFileSync(f)
  const h = createHash("sha256").update(bytes).digest("hex")
  const list = byHash.get(h) ?? []
  list.push(relative(root, f))
  byHash.set(h, list)
}
const exactDuplicates = [...byHash.values()].filter(list => list.length > 1)

console.log("=== 代码规模基线 ===")
for (const s of wsStats) {
  console.log(`  ${s.ws.padEnd(32)} prod: ${String(s.srcFiles).padStart(3)} files / ${String(s.srcLoc).padStart(6)} LOC | tests: ${String(s.testFiles).padStart(2)} files / ${String(s.testLoc).padStart(5)} LOC`)
}
console.log(`  TS 生产总计: ${prodFiles.size} files / ${totalProdTsLoc} LOC | TS 测试总计: ${totalTestTsLoc} LOC`)
console.log(`  Python agent/harness_agent: ${agentProdFiles.length} files / ${agentProdLoc} LOC | tests: ${agentTestFiles.length} files / ${agentTestLoc} LOC`)
console.log(`  docs/developer/previews: ${previewDocsLoc} LOC`)

console.log("\n=== 生产入口图可达性 ===")
console.log(`  可达生产文件: ${reachable.size}/${prodFiles.size} (${((reachable.size / prodFiles.size) * 100).toFixed(1)}%)`)
console.log(`  desktop 历史预览脚本入口文件 (hc*-preview): ${previewEntries.size} 个 (${[...previewEntries].reduce((s, f) => s + countLines(f), 0)} LOC)`)
console.log(`  其余不可达文件: ${trueDeadFiles.length} 个`)
for (const f of trueDeadFiles) console.log(`    - ${relative(root, f)} (${countLines(f)} LOC)`)

console.log("\n=== 字节级完全重复 TS/TSX 生产文件 ===")
if (exactDuplicates.length === 0) console.log("  0 组完全重复生产文件")
for (const grp of exactDuplicates) {
  console.log(`  [重复 ${countLines(join(root, grp[0]))} LOC] ${grp.join(" <==> ")}`)
}
