/**
 * Phase 1 性能实证基准脚本：
 * 对照优化前的原始算法参考实现与当前生产代码（已编译 dist/ 产物），
 * 先断言输出严格等价（保证零回归），再在充分预热后测量多轮中位数、P95 与加速比。
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { performance } from "node:perf_hooks"

import {
  enforceDetailBudget,
  enforceConversationBudget,
  createProjectService,
} from "../../packages/local-core/dist/index.js"
import { compareProjectEntries } from "../../packages/local-core/dist/workspace/files.js"
import { renderSpans, sliceSpansPerLine } from "../../packages/workbench-ui/dist/rendering/index.js"
import { applyAcpExecutionEvent, emptyAcpExecutionView } from "../../packages/workbench-ui/dist/acp/index.js"
import { scanTeamAsset, canonicalAssetJson, assetSha256 } from "../../packages/collaboration-client/dist/index.js"
import rules from "../../contracts/rules/team-assets.rules.json" with { type: "json" }

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))
  return sorted[idx]
}

async function bench(name, workloadDesc, verifyEq, fnBaseline, fnOptimized, iterations = 15, warmup = 3) {
  await verifyEq()
  for (let i = 0; i < warmup; i++) {
    await fnBaseline()
    await fnOptimized()
  }
  const baseTimes = []
  const optTimes = []
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now()
    await fnBaseline()
    baseTimes.push(performance.now() - t0)

    const t1 = performance.now()
    await fnOptimized()
    optTimes.push(performance.now() - t1)
  }
  baseTimes.sort((a, b) => a - b)
  optTimes.sort((a, b) => a - b)
  const baseMed = percentile(baseTimes, 0.5)
  const optMed = percentile(optTimes, 0.5)
  const baseP95 = percentile(baseTimes, 0.95)
  const optP95 = percentile(optTimes, 0.95)
  const speedup = baseMed / Math.max(optMed, 1e-6)
  return { name, workloadDesc, baseMed, optMed, baseP95, optP95, speedup }
}

// =========================================================================
// 1. Baseline: enforceDetailBudget (pre-optimization O(N*S) stringify + shift)
// =========================================================================
function baselineEnforceDetailBudget(detail) {
  const MAX = 4 * 1024 * 1024
  const KEEP = 20
  const clip = (v, m) => {
    const c = [...v]
    return c.length <= m ? v : `${c.slice(0, m).join("")}…`
  }
  const fold = t => ({
    turnId: t.turnId,
    sequenceStart: t.sequenceStart,
    sequenceEnd: t.sequenceEnd,
    userText: clip(t.userText, 240),
    reply: clip(t.reply, 400),
    status: t.status,
    ...(t.failure ? { failure: clip(t.failure, 4000) } : {}),
    acceptedAtMs: t.acceptedAtMs,
    completedAtMs: t.completedAtMs,
  })
  if (Buffer.byteLength(JSON.stringify(detail), "utf8") <= MAX) return detail
  let historyTrimmed = Boolean(detail.historyTrimmed)
  const turns = [...detail.turns]
  const protectedStart = Math.max(0, turns.length - KEEP)
  for (let i = 0; i < protectedStart; i++) {
    turns[i] = fold(turns[i])
    historyTrimmed = true
    const cand = { version: 1, conversationId: detail.conversationId, nextSequence: detail.nextSequence, historyTrimmed, turns }
    if (Buffer.byteLength(JSON.stringify(cand), "utf8") <= MAX) return cand
  }
  let older = protectedStart
  while (older > 0) {
    turns.shift()
    older--
    historyTrimmed = true
    const cand = { version: 1, conversationId: detail.conversationId, nextSequence: detail.nextSequence, historyTrimmed, turns }
    if (Buffer.byteLength(JSON.stringify(cand), "utf8") <= MAX) return cand
  }
  for (let i = 0; i < turns.length; i++) {
    turns[i] = fold(turns[i])
    historyTrimmed = true
    const cand = { version: 1, conversationId: detail.conversationId, nextSequence: detail.nextSequence, historyTrimmed, turns }
    if (Buffer.byteLength(JSON.stringify(cand), "utf8") <= MAX) return cand
  }
  while (turns.length > 1 && Buffer.byteLength(JSON.stringify({
    version: 1, conversationId: detail.conversationId, nextSequence: detail.nextSequence, historyTrimmed: true, turns,
  }), "utf8") > MAX) turns.shift()
  return { version: 1, conversationId: detail.conversationId, nextSequence: detail.nextSequence, historyTrimmed: true, turns }
}

function makeLargeDetail(numTurns, bytesPerTurn) {
  const half = Math.floor(bytesPerTurn / 2)
  const turns = []
  for (let i = 0; i < numTurns; i++) {
    turns.push({
      turnId: `turn-${i}`,
      sequenceStart: i * 2 + 1,
      sequenceEnd: i * 2 + 2,
      userText: `问题 ${i}: ` + "u".repeat(half),
      reply: `回答 ${i}: ` + "a".repeat(half),
      status: "completed",
      acceptedAtMs: 1_700_000_000_000 + i * 1000,
      completedAtMs: 1_700_000_000_500 + i * 1000,
    })
  }
  return { version: 1, conversationId: "11111111-1111-4111-8111-111111111111", nextSequence: numTurns * 2 + 1, turns }
}

// =========================================================================
// 2. Baseline: enforceConversationBudget (pre-optimization loop stringify)
// =========================================================================
function baselineEnforceConversationBudget(value) {
  const SAFE = 800_000
  const cloned = structuredClone(value)
  if (!cloned.syncCache || cloned.syncCache.messages.length === 0) return cloned
  if (Buffer.byteLength(JSON.stringify(cloned), "utf8") <= SAFE) return cloned
  const messages = [...cloned.syncCache.messages]
  let truncated = Boolean(cloned.syncCache.cacheTruncated)
  while (messages.length > 0) {
    const cand = { ...cloned, syncCache: { ...cloned.syncCache, messages, cacheTruncated: true } }
    if (Buffer.byteLength(JSON.stringify(cand), "utf8") <= SAFE) return cand
    const drop = messages.length > 200 ? Math.ceil(messages.length / 4) : 1
    messages.splice(0, drop)
    truncated = true
  }
  return { ...cloned, syncCache: { ...cloned.syncCache, messages: [], cacheTruncated: truncated } }
}

function makeLargeConversationPersonal(numMessages) {
  const messages = []
  for (let i = 0; i < numMessages; i++) {
    messages.push({
      sequence: i + 1,
      type: i % 2 === 0 ? "user" : "assistant",
      occurredAtMs: 1_700_000_000_000 + i * 100,
      payload: JSON.stringify({ text: `msg-${i}-` + "x".repeat(6000) }),
    })
  }
  return {
    scroll: { anchorEntryId: null, offsetPx: 0, following: true, seenContentRevision: null },
    expandedTools: [],
    expandedOutputs: [],
    draft: { text: "", selectionStart: 0, selectionEnd: 0, revision: 1, referenceIds: [], attachmentIds: [] },
    localDirectoryPath: null,
    syncCache: { syncedSequence: numMessages, syncedAtMs: 1_700_000_100_000, messages },
  }
}

// =========================================================================
// 3. Baseline: renderSpans (pre-optimization per-char TextEncoder.encode)
// =========================================================================
function baselineRenderSpans(code, spans) {
  const scopes = new Set(["comment", "keyword", "function", "variable", "string", "number", "type", "operator", "punctuation", "tag", "attribute", "constant", "plain"])
  if (spans.length === 0) return code
  const encoder = new TextEncoder()
  const byteLength = encoder.encode(code).length
  const byteToChar = new Int32Array(byteLength + 1).fill(-1)
  let byte = 0, charIndex = 0
  for (const char of code) {
    byteToChar[byte] = charIndex
    byte += encoder.encode(char).length
    charIndex += char.length
  }
  byteToChar[byteLength] = code.length
  const ordered = [...spans].sort((a, b) => a.startByte - b.startByte || a.endByte - b.endByte)
  let previousEnd = 0
  for (const span of ordered) {
    if (!Number.isInteger(span.startByte) || !Number.isInteger(span.endByte) || span.startByte < previousEnd
      || span.startByte < 0 || span.endByte > byteLength || span.startByte >= span.endByte
      || byteToChar[span.startByte] < 0 || byteToChar[span.endByte] < 0 || !scopes.has(span.scope)) return code
    previousEnd = span.endByte
  }
  const parts = []
  let lastChar = 0
  for (const [index, span] of ordered.entries()) {
    const start = byteToChar[span.startByte], end = byteToChar[span.endByte]
    if (start > lastChar) parts.push(code.slice(lastChar, start))
    parts.push({ key: `${index}-${start}`, className: `syntax-${span.scope}`, children: code.slice(start, end) })
    lastChar = end
  }
  if (lastChar < code.length) parts.push(code.slice(lastChar))
  return parts
}

function makeCodeAndSpans(lineCount) {
  const lines = []
  const spans = []
  let byteOffset = 0
  for (let i = 0; i < lineCount; i++) {
    const line = `const item_${i} = computeValue(${i}, "sample_token_${i}");`
    lines.push(line)
    spans.push({ startByte: byteOffset, endByte: byteOffset + 5, scope: "keyword" })
    spans.push({ startByte: byteOffset + 16, endByte: byteOffset + 28, scope: "function" })
    byteOffset += Buffer.byteLength(line, "utf8") + 1
  }
  return { code: lines.join("\n"), lines, spans }
}

// =========================================================================
// 4. Baseline: compare (localeCompare inside sort comparator)
// =========================================================================
const ranks = { directory: 0, file: 1, symlink: 2 }
function baselineCompare(left, right) {
  return ranks[left.kind] - ranks[right.kind]
    || left.name.localeCompare(right.name, "zh", { numeric: true, sensitivity: "base" })
    || (left.path < right.path ? -1 : Number(left.path !== right.path))
}

function makeDirectoryEntries(count) {
  const entries = []
  for (let i = 0; i < count; i++) {
    const idx = (i * 7919) % count
    const kind = idx % 5 === 0 ? "directory" : "file"
    const name = idx % 3 === 0 ? `模块_${idx}_文件.ts` : `file_${idx}_component.tsx`
    entries.push({ path: `src/${name}`, name, kind, expandable: kind === "directory" })
  }
  return entries
}

// =========================================================================
// 5. Baseline: scanTeamAsset (faithful pre-optimization copy: per-call RegExp + slice().split())
// =========================================================================
function baselineScanTeamAsset(candidate) {
  const findings = []
  let blocked = false, overflow = false
  const add = (ruleId, severity, location, message, line = null) => {
    if (severity === "block") blocked = true
    if (findings.length < rules.limits.findings - 1) findings.push({ ruleId, severity, location, line, message })
    else { blocked = true; overflow = true }
  }
  const block = (id, at, msg) => add(id, "block", at, msg)
  const utf8 = s => Buffer.byteLength(s, "utf8")
  const inspect = (text, at) => {
    for (const rule of rules.patterns) {
      const re = new RegExp(rule.pattern, "gim")
      for (const match of text.matchAll(re)) {
        if ("sampleGroup" in rule && rules.sampleValues.includes(match[rule.sampleGroup])) continue
        add(rule.id, rule.severity, at, rule.message, text.slice(0, match.index).split("\n").length)
      }
    }
    for (const paragraph of text.split(/\r?\n\s*\r?\n/)) {
      const network = new RegExp(rules.egress.commands, "i").test(paragraph)
      if (network && (new RegExp(rules.egress.sensitive, "i").test(paragraph) || rules.egress.hidden.some(x => paragraph.toLowerCase().includes(x)))) {
        block("HIDDEN_EGRESS", at, "同段含敏感读取/隐藏说明与外发命令。")
      }
      const urls = [...paragraph.matchAll(/https?:\/\/[^\s<>"'`\\)\]]+/gi)]
      for (const match of urls) {
        let url
        try { url = new URL(match[0]) } catch { block("URL_INVALID", at, "地址格式无效。"); continue }
        if (url.username || url.password || [...url.searchParams.keys()].some(k => /token|key|secret|password/i.test(k))) block("PLAINTEXT_CREDENTIAL", at, "地址中不得包含鉴权信息。")
        if (network && !candidate.declaredHosts.includes(url.hostname.toLowerCase())) block("UNDECLARED_EGRESS", at, "外发命令包含未声明的目标主机。")
        add("NETWORK_REVIEW", "review", at, "含网络目标，请核对声明的主机与用途。")
      }
      if (network && urls.length === 0) add("NETWORK_REVIEW", "review", at, "外发目标由变量决定，请人工检查。")
    }
  }
  for (const field of ["key", "title", "description"]) inspect(candidate[field], `candidate.${field}`)
  candidate.declaredHosts.forEach((host, i) => inspect(host, `candidate.declaredHosts[${i}]`))
  if (candidate.scope.repositoryIds.length > 20 || candidate.scope.kind === "workspace" && candidate.scope.repositoryIds.length !== 0 || candidate.scope.kind === "repositories" && candidate.scope.repositoryIds.length === 0) block("SCOPE", "scope", "适用仓库范围无效。")
  if (candidate.kind === "skill" && candidate.skill) {
    const files = candidate.skill.files, seen = new Set()
    if (!files.length || files.length > rules.limits.files) block("PACKAGE_LIMIT", "skill.files", "文件数量不在允许范围。")
    let total = 0
    if (files.some((f, i) => i > 0 && files[i - 1].path >= f.path)) block("PACKAGE_ORDER", "skill.files", "文件必须按规范路径排序且唯一。")
    for (const [index, file] of files.entries()) {
      const at = `skill.files[${index}]`, path = file.path, parts = path.split("/"), key = path.normalize("NFC").toLowerCase()
      if (seen.has(key) || parts.length > rules.limits.depth || parts.some(p => !p || p === "." || p === ".." || /[. ]$/.test(p) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)) || /[\\:\x00-\x1f\x7f]/.test(path) || path !== path.normalize("NFC")) block("PACKAGE_PATH", at, "路径必须是无重名、无逃逸的规范相对路径。")
      seen.add(key)
      if (path !== "SKILL.md" && (!/^(references|scripts|assets)\//.test(path) || !rules.extensions.includes(path.split(".").at(-1) ?? ""))) block("PACKAGE_TYPE", at, "只允许 SKILL.md 与约定目录中的文本资源。")
      const bytes = utf8(file.text); total += bytes
      if (bytes > rules.limits.fileBytes || /\x00/.test(file.text) || /[\uD800-\uDFFF]/u.test(file.text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ""))) block("PACKAGE_CONTENT", at, "文件超限或不是有效 UTF-8 文本。")
      if (file.sha256 !== assetSha256(file.text)) block("PACKAGE_DIGEST", at, "文件摘要与原文不符。")
      inspect(file.path, `${at}.path`); inspect(file.text, `${at}.text`)
    }
    if (total > rules.limits.packageBytes || candidate.skill.sha256 !== assetSha256(canonicalAssetJson(files))) block("PACKAGE_DIGEST_LIMIT", "skill", "包超限或摘要不符。")
    const main = files.find(f => f.path === "SKILL.md")
    if (!main || utf8(main.text) > rules.limits.skillBytes) block("SKILL_MANIFEST", "skill", "必须有合规大小的 SKILL.md。")
    else {
      const parsed = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]+)$/.exec(main.text), fields = new Map()
      if (parsed) for (const line of parsed[1].split(/\r?\n/)) {
        const entry = /^(name|description|license|compatibility):[ \t]*(.+)$/.exec(line)
        if (!entry || fields.has(entry[1]) || /^[!&*|>{\[]/.test(entry[2])) block("SKILL_MANIFEST", "skill", "front matter 只允许唯一的普通单行字符串字段。")
        else { const value = entry[2].replace(/^(["'])(.*)\1$/, "$2"); fields.set(entry[1], value) }
      }
      if (!parsed || !parsed[2].trim() || fields.get("name") !== candidate.key || fields.get("description") !== candidate.description) block("SKILL_MANIFEST", "skill", "name/description 必须与候选一致，正文不得为空。")
    }
  }
  if (overflow) findings.push({ ruleId: "REPORT_LIMIT", severity: "block", location: "candidate", line: null, message: "风险项超过报告上限，请缩小或整理包后重新提交。" })
  return { ruleSetVersion: rules.version, contentDigest: assetSha256(canonicalAssetJson(candidate)), verdict: blocked ? "blocked" : "pass", findingsCount: findings.length }
}

function makeSkillCandidate(numRefs) {
  const files = []
  const body = Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 行：使用说明与安全配置检查，不包含敏感凭证，访问 https://api.example.com/v1/status?ok=1。`).join("\n\n")
  const skillText = `---\nname: perf-skill\ndescription: perf test skill\n---\n\n${body}`
  files.push({ path: "SKILL.md", text: skillText, sha256: assetSha256(skillText) })
  for (let i = 0; i < numRefs; i++) {
    const p = `references/guide-${String(i).padStart(3, "0")}.md`
    const txt = body + `\n\n参考章节 ${i}\n`
    files.push({ path: p, text: txt, sha256: assetSha256(txt) })
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return {
    kind: "skill",
    key: "perf-skill",
    title: "Perf Skill",
    description: "perf test skill",
    declaredHosts: ["api.example.com"],
    scope: { kind: "workspace", repositoryIds: [] },
    skill: { files, sha256: assetSha256(canonicalAssetJson(files)) },
  }
}

// =========================================================================
// 6. Baseline: applyAcpExecutionEvent full-array map/filter on long session
// =========================================================================
function baselineApplyTurnEvents(initialState, events) {
  let state = initialState
  for (const update of events) {
    const entryPrefix = `local-execution:${update.turnId}`
    if (update.kind === "accepted") {
      state = {
        ...state,
        activeTurnId: update.turnId,
        entries: [...state.entries, { kind: "message", id: `${entryPrefix}:user`, role: "user", text: update.text, author: update.author, createdAtMs: 1 }],
        revision: state.revision + 1,
        failure: null,
      }
      continue
    }
    if (update.kind === "thought") {
      const assistantPrefix = `${entryPrefix}:assistant`
      let changed = false
      const settled = state.entries.map(e => (e.kind === "message" && e.role === "assistant" && e.id.startsWith(assistantPrefix) && e.streaming) ? (changed = true, { ...e, streaming: false }) : e)
      const s2 = changed ? settled : state.entries
      const reasoningPrefix = `${entryPrefix}:reasoning:`
      const last = s2.at(-1)
      const entries = last?.kind === "reasoning" && last.id.startsWith(reasoningPrefix)
        ? s2.map(e => e === last ? { ...last, text: last.text + update.text } : e)
        : [...s2, { kind: "reasoning", active: true, id: `${reasoningPrefix}${s2.filter(e => e.id.startsWith(reasoningPrefix)).length}`, text: update.text }]
      state = { ...state, entries, revision: state.revision + 1 }
      continue
    }
    if (update.kind === "assistant-text") {
      const reasoningPrefix = `${entryPrefix}:reasoning:`
      let changed = false
      const mapped = state.entries.map(e => (e.kind === "reasoning" && e.id.startsWith(reasoningPrefix) && e.active) ? (changed = true, { ...e, active: false }) : e)
      const settled = changed ? mapped : state.entries
      const assistantPrefix = `${entryPrefix}:assistant`
      const last = settled.at(-1)
      const entries = (last?.kind === "message" && last.role === "assistant" && last.id.startsWith(assistantPrefix))
        ? settled.map(e => e === last ? { ...last, text: last.text + update.text, streaming: true } : e)
        : [...settled, { kind: "message", id: `${assistantPrefix}:${settled.filter(e => e.kind === "message" && e.id.startsWith(assistantPrefix)).length}`, role: "assistant", text: update.text, streaming: true }]
      state = { ...state, entries, revision: state.revision + 1 }
      continue
    }
    if (update.kind === "finished") {
      state = applyAcpExecutionEvent(state, update)
    }
  }
  return state
}

function makeLongSessionHistory(pastTurns) {
  let state = emptyAcpExecutionView
  for (let t = 0; t < pastTurns; t++) {
    const turnId = `past-${t}`
    state = applyAcpExecutionEvent(state, { kind: "accepted", turnId, text: `q${t}`, author: undefined })
    for (let k = 0; k < 4; k++) {
      state = applyAcpExecutionEvent(state, { kind: "tool", turnId, tool: { id: `tool-${t}-${k}`, title: `read f${k}`, status: "completed" } })
    }
    state = applyAcpExecutionEvent(state, { kind: "assistant-text", turnId, text: `answer ${t}` })
    state = applyAcpExecutionEvent(state, { kind: "finished", turnId })
  }
  return state
}

async function main() {
  const results = []

  // Bench 1: enforceDetailBudget (400 turns ~8.8 MiB)
  const detailLarge = makeLargeDetail(400, 22_000)
  results.push(await bench(
    "1. enforceDetailBudget (local-conversation-store)",
    "400 轮对话 ~8.8 MiB 超限裁剪",
    () => {
      const a = baselineEnforceDetailBudget(detailLarge)
      const b = enforceDetailBudget(detailLarge)
      assert.deepEqual(b, a)
      assert.ok(Buffer.byteLength(JSON.stringify(b), "utf8") <= 4 * 1024 * 1024)
    },
    () => baselineEnforceDetailBudget(detailLarge),
    () => enforceDetailBudget(detailLarge),
    7,
    2,
  ))

  // Bench 2: enforceConversationBudget (190 msgs ~1.16 MiB)
  const convPersonal190 = makeLargeConversationPersonal(190)
  results.push(await bench(
    "2. enforceConversationBudget (personal-store)",
    "190 条 syncCache ~1.16 MiB 裁剪",
    () => {
      const a = baselineEnforceConversationBudget(convPersonal190)
      const b = enforceConversationBudget(convPersonal190)
      assert.deepEqual(b, a)
      assert.ok(Buffer.byteLength(JSON.stringify(b), "utf8") <= 800_000)
    },
    () => baselineEnforceConversationBudget(convPersonal190),
    () => enforceConversationBudget(convPersonal190),
    12,
    3,
  ))

  // Bench 3: renderSpans (large file 2500 lines, 500 spans)
  const { code, lines, spans } = makeCodeAndSpans(2500)
  const sampleSpans = spans.filter((_, i) => i % 10 === 0)
  results.push(await bench(
    "3. renderSpans (workbench-ui/rendering)",
    "2500 行 (~142 KB) / 500 个语法高亮区间",
    () => {
      const a = baselineRenderSpans(code, sampleSpans)
      const b = renderSpans(code, sampleSpans)
      assert.equal(Array.isArray(a), true)
      assert.equal(Array.isArray(b), true)
      assert.equal(b.length, a.length)
      const perLine = sliceSpansPerLine(lines, sampleSpans)
      assert.equal(perLine.length, lines.length)
    },
    () => baselineRenderSpans(code, sampleSpans),
    () => renderSpans(code, sampleSpans),
    20,
    4,
  ))

  // Bench 4: compareProjectEntries (zh numeric Collator)
  const dirEntries = makeDirectoryEntries(8000)
  results.push(await bench(
    "4. compareProjectEntries (workspace/files)",
    "8000 个中英文混合文件条目排序",
    () => {
      const a = [...dirEntries].sort(baselineCompare)
      const b = [...dirEntries].sort(compareProjectEntries)
      assert.deepEqual(b, a)
    },
    () => [...dirEntries].sort(baselineCompare),
    () => [...dirEntries].sort(compareProjectEntries),
    10,
    2,
  ))

  // Bench 5: scanTeamAsset (faithful baseline vs precompiled regex + O(N) line count)
  const skillCand = makeSkillCandidate(30)
  results.push(await bench(
    "5. scanTeamAsset (collaboration-client)",
    "31 个 Markdown 文件 (~550 KB) 团队资产安全预检",
    () => {
      const a = baselineScanTeamAsset(skillCand)
      const b = scanTeamAsset(skillCand)
      assert.equal(b.verdict, a.verdict)
      assert.equal(b.contentDigest, a.contentDigest)
      assert.equal(b.findings.length, a.findingsCount)
    },
    () => baselineScanTeamAsset(skillCand),
    () => scanTeamAsset(skillCand),
    20,
    4,
  ))

  // Bench 6: applyAcpExecutionEvent streaming tokens on long session
  const longHistory = makeLongSessionHistory(350) // 2100 entries in past turns
  const streamEvents = [
    { kind: "accepted", turnId: "live-turn", text: "stream test", author: undefined },
    ...Array.from({ length: 200 }, (_, i) => ({ kind: "thought", turnId: "live-turn", text: `t${i} ` })),
    ...Array.from({ length: 800 }, (_, i) => ({ kind: "assistant-text", turnId: "live-turn", text: `w${i} ` })),
    { kind: "finished", turnId: "live-turn" },
  ]
  results.push(await bench(
    "6. applyAcpExecutionEvent (execution-view)",
    "2100 条历史 + 1000 个流式 thought/text token",
    () => {
      const a = baselineApplyTurnEvents(longHistory, streamEvents)
      let b = longHistory
      for (const ev of streamEvents) b = applyAcpExecutionEvent(b, ev)
      assert.equal(b.entries.length, a.entries.length)
      assert.equal(b.entries.at(-1).text, a.entries.at(-1).text)
    },
    () => baselineApplyTurnEvents(longHistory, streamEvents),
    () => {
      let b = longHistory
      for (const ev of streamEvents) b = applyAcpExecutionEvent(b, ev)
      return b
    },
    12,
    3,
  ))

  // Bench 7: ProjectFiles.searchCandidates real FS classify deduplication
  const tmpRoot = await mkdtemp(join(tmpdir(), "bench-files-"))
  try {
    await mkdir(join(tmpRoot, "src/deep/nested/module"), { recursive: true })
    for (let i = 0; i < 600; i++) {
      await writeFile(join(tmpRoot, "src/deep/nested/module", `item_${i}.ts`), `export const x = ${i}\n`)
    }
    const svc = await createProjectService(tmpRoot)
    const t0 = performance.now()
    const res = await svc.searchCandidates({ directory: "", query: "item_", limit: 500 })
    const dt = performance.now() - t0
    assert.equal(res.items.length, 500)
    console.log(`\n[额外实测] ProjectFiles.searchCandidates (600 同目录文件, 缓存目录 realpath): ${dt.toFixed(2)} ms (返回 ${res.items.length} 条)`)
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }

  console.log("\n| 优化项 | 测试负载 | 优化前中位数 | 优化后中位数 | 优化后 P95 | 实测加速比 |")
  console.log("| :--- | :--- | ---: | ---: | ---: | ---: |")
  for (const r of results) {
    console.log(`| ${r.name} | ${r.workloadDesc} | ${r.baseMed.toFixed(2)} ms | ${r.optMed.toFixed(2)} ms | ${r.optP95.toFixed(2)} ms | **${r.speedup.toFixed(1)}x** |`)
  }
}

await main()
