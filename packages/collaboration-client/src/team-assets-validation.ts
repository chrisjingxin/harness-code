/**
 * 团队资产的本机静态预检；服务端会按相同版本独立重扫。
 * 固定候选 → 路径/结构/摘要校验 → 有界文本模式 → 受限风险报告；不执行候选或访问网络。
 */
import { createHash } from "node:crypto"
import rules from "./rules/team-assets.rules.json" with { type: "json" }
import type { AssetFinding, AssetScanReport, TeamAssetCandidate } from "./types/team-assets.js"

/** 固定键顺序和文件原文，供 Java 与 TS 比对同一发布材料；不用于本机秘密。 */
export function canonicalAssetJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalAssetJson).join(",")}]`
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalAssetJson((value as Record<string, unknown>)[k])}`).join(",")}}`
  return JSON.stringify(value)
}
export const assetSha256 = (text: string) => createHash("sha256").update(text).digest("hex")
export const teamAssetRuleSetVersion = rules.version

const compiledPatterns = rules.patterns.map(rule => ({
  ...rule,
  regex: new RegExp(rule.pattern, "gim"),
}))
const sampleValueSet = new Set(rules.sampleValues)
const allowedExtensionSet = new Set(rules.extensions)
const bannedExecutableSet = new Set(rules.mcp.bannedExecutables)
const egressCommandsRe = new RegExp(rules.egress.commands, "i")
const egressSensitiveRe = new RegExp(rules.egress.sensitive, "i")
const egressHiddenLower = rules.egress.hidden.map(x => x.toLowerCase())
const sensitiveNamesRe = new RegExp(rules.mcp.sensitiveNames, "i")
const urlMatchRe = /https?:\/\/[^\s<>"'`\\)\]]+/gi
const httpSchemeRe = /https?:/i
const querySecretKeyRe = /token|key|secret|password/i

/** 增量统计区间内换行数，避免每处匹配切片整段前缀产生 O(M·N) 内存拷贝。 */
function countNewlinesBetween(text: string, from: number, to: number): number {
  let count = 0
  let pos = from
  while (pos < to) {
    const idx = text.indexOf("\n", pos)
    if (idx === -1 || idx >= to) break
    count += 1
    pos = idx + 1
  }
  return count
}

/** 输入须先过封闭 Schema。报告只给字段索引/行号与固定说明，不回显密钥命中。 */
export function scanTeamAsset(candidate: TeamAssetCandidate): AssetScanReport {
  const findings: AssetFinding[] = []
  let blocked = false, overflow = false
  const add = (ruleId: string, severity: "block" | "review", location: string, message: string, line: number | null = null) => {
    if (severity === "block") blocked = true
    if (findings.length < rules.limits.findings - 1) findings.push({ ruleId, severity, location, line, message })
    else { blocked = true; overflow = true }
  }
  const block = (id: string, at: string, msg: string) => add(id, "block", at, msg)
  const utf8 = (s: string) => Buffer.byteLength(s, "utf8")
  const inspect = (text: string, at: string) => {
    for (const rule of compiledPatterns) {
      let line = 1
      let lastPos = 0
      for (const match of text.matchAll(rule.regex)) {
        const index = match.index ?? 0
        line += countNewlinesBetween(text, lastPos, index)
        lastPos = index
        if ("sampleGroup" in rule && sampleValueSet.has(match[rule.sampleGroup!] ?? "")) continue
        add(rule.id, rule.severity as "block" | "review", at, rule.message, line)
      }
    }
    for (const paragraph of text.split(/\r?\n\s*\r?\n/)) {
      const network = egressCommandsRe.test(paragraph)
      if (network) {
        const lowerParagraph = paragraph.toLowerCase()
        if (egressSensitiveRe.test(paragraph) || egressHiddenLower.some(x => lowerParagraph.includes(x))) {
          block("HIDDEN_EGRESS", at, "同段含敏感读取/隐藏说明与外发命令。")
        }
      }
      const mayHaveUrl = httpSchemeRe.test(paragraph)
      const urls = mayHaveUrl ? [...paragraph.matchAll(urlMatchRe)] : []
      for (const match of urls) {
        let url: URL
        try { url = new URL(match[0]) } catch { block("URL_INVALID", at, "地址格式无效。"); continue }
        if (url.username || url.password || [...url.searchParams.keys()].some(k => querySecretKeyRe.test(k))) block("PLAINTEXT_CREDENTIAL", at, "地址中不得包含鉴权信息。")
        if (network && !candidate.declaredHosts.includes(url.hostname.toLowerCase())) block("UNDECLARED_EGRESS", at, "外发命令包含未声明的目标主机。")
        add("NETWORK_REVIEW", "review", at, "含网络目标，请核对声明的主机与用途。")
      }
      if (network && urls.length === 0) add("NETWORK_REVIEW", "review", at, "外发目标由变量决定，请人工检查。")
    }
  }
  for (const field of ["key", "title", "description"] as const) inspect(candidate[field], `candidate.${field}`)
  candidate.declaredHosts.forEach((host, i) => inspect(host, `candidate.declaredHosts[${i}]`))
  if (candidate.scope.repositoryIds.length > 20 || candidate.scope.kind === "workspace" && candidate.scope.repositoryIds.length !== 0 || candidate.scope.kind === "repositories" && candidate.scope.repositoryIds.length === 0) block("SCOPE", "scope", "适用仓库范围无效。")
  if (candidate.kind === "skill" && candidate.skill) {
    const files = candidate.skill.files, seen = new Set<string>()
    if (!files.length || files.length > rules.limits.files) block("PACKAGE_LIMIT", "skill.files", "文件数量不在允许范围。")
    let total = 0
    if (files.some((f, i) => i > 0 && files[i - 1].path >= f.path)) block("PACKAGE_ORDER", "skill.files", "文件必须按规范路径排序且唯一。")
    for (const [index, file] of files.entries()) {
      const at = `skill.files[${index}]`, path = file.path, parts = path.split("/"), key = path.normalize("NFC").toLowerCase()
      if (seen.has(key) || parts.length > rules.limits.depth || parts.some(p => !p || p === "." || p === ".." || /[. ]$/.test(p) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)) || /[\\:\x00-\x1f\x7f]/.test(path) || path !== path.normalize("NFC")) block("PACKAGE_PATH", at, "路径必须是无重名、无逃逸的规范相对路径。")
      seen.add(key)
      if (path !== "SKILL.md" && (!/^(references|scripts|assets)\//.test(path) || !allowedExtensionSet.has(path.split(".").at(-1) ?? ""))) block("PACKAGE_TYPE", at, "只允许 SKILL.md 与约定目录中的文本资源。")
      const bytes = utf8(file.text); total += bytes
      if (bytes > rules.limits.fileBytes || /\x00/.test(file.text) || /[\uD800-\uDFFF]/u.test(file.text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ""))) block("PACKAGE_CONTENT", at, "文件超限或不是有效 UTF-8 文本。")
      if (file.sha256 !== assetSha256(file.text)) block("PACKAGE_DIGEST", at, "文件摘要与原文不符。")
      inspect(file.path, `${at}.path`); inspect(file.text, `${at}.text`)
    }
    if (total > rules.limits.packageBytes || candidate.skill.sha256 !== assetSha256(canonicalAssetJson(files))) block("PACKAGE_DIGEST_LIMIT", "skill", "包超限或摘要不符。")
    const main = files.find(f => f.path === "SKILL.md")
    if (!main || utf8(main.text) > rules.limits.skillBytes) block("SKILL_MANIFEST", "skill", "必须有合规大小的 SKILL.md。")
    else {
      const parsed = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]+)$/.exec(main.text), fields = new Map<string, string>()
      if (parsed) for (const line of parsed[1].split(/\r?\n/)) {
        const entry = /^(name|description|license|compatibility):[ \t]*(.+)$/.exec(line)
        if (!entry || fields.has(entry[1]) || /^[!&*|>{\[]/.test(entry[2])) block("SKILL_MANIFEST", "skill", "front matter 只允许唯一的普通单行字符串字段。")
        else { const value = entry[2].replace(/^(["'])(.*)\1$/, "$2"); fields.set(entry[1], value) }
      }
      if (!parsed || !parsed[2].trim() || fields.get("name") !== candidate.key || fields.get("description") !== candidate.description) block("SKILL_MANIFEST", "skill", "name/description 必须与候选一致，正文不得为空。")
    }
  } else if (candidate.kind === "mcp" && candidate.mcp) {
    const mcp = candidate.mcp, slots = new Set(mcp.secretSlots.map(s => s.key))
    if (slots.size !== mcp.secretSlots.length) block("MCP_TEMPLATE", "mcp.secretSlots", "凭据槽不得重复。")
    if (mcp.url) inspect(mcp.url, "mcp.url")
    if (mcp.executableLabel) inspect(mcp.executableLabel, "mcp.executableLabel")
    mcp.args.forEach((arg, i) => inspect(arg, `mcp.args[${i}]`))
    mcp.secretSlots.forEach((slot, i) => { inspect(slot.key, `mcp.secretSlots[${i}].key`); inspect(slot.description, `mcp.secretSlots[${i}].description`) })
    const named = (values: typeof mcp.headers, group: string) => {
      const names = new Set<string>()
      for (const [index, v] of values.entries()) {
        const at = `mcp.${group}[${index}]`, key = group === "headers" ? v.name.toLowerCase() : v.name
        if (names.has(key) || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(v.name) || /[\r\n\0]/.test(v.binding.value)) block("MCP_TEMPLATE", at, "名称重复、无效或值含控制字符。")
        names.add(key)
        inspect(v.name, `${at}.name`)
        if (v.binding.kind === "literal") inspect(v.binding.value, `${at}.binding.value`)
        if (v.binding.kind === "localSecret" && !slots.has(v.binding.value)) block("MCP_TEMPLATE", at, "凭据引用必须对应已声明槽。")
        if (v.binding.kind === "literal" && sensitiveNamesRe.test(v.name)) block("PLAINTEXT_CREDENTIAL", at, "敏感头或环境变量必须使用本机槽。")
        if (v.binding.kind === "literal" && v.binding.value.includes("${")) block("MCP_TEMPLATE", at, "模板不允许环境插值。")
      }
    }
    named(mcp.headers, "headers"); named(mcp.env, "env")
    if (mcp.transport === "http") {
      try {
        const url = new URL(mcp.url ?? ""), loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
        if (!(url.protocol === "https:" || url.protocol === "http:" && loopback) || url.username || url.password || url.search || url.hash || /[\s\0]/.test(mcp.url ?? "") || !candidate.declaredHosts.includes(url.hostname) || mcp.executableLabel !== null || mcp.args.length || mcp.env.length) block("MCP_TEMPLATE", "mcp.url", "HTTP 须为已声明 HTTPS/回环地址，无鉴权/query/fragment 或启动参数。")
      } catch { block("MCP_TEMPLATE", "mcp.url", "HTTP 地址无效。") }
    } else {
      const label = mcp.executableLabel ?? ""
      if (mcp.url !== null || mcp.headers.length || !/^[A-Za-z0-9_-]+(?:\.exe)?$/.test(label) || bannedExecutableSet.has(label.replace(/\.exe$/i, "").toLowerCase()) || mcp.args.some(a => rules.mcp.bannedArguments.some(x => a === x || a.startsWith(x + "=")) || /\$\{|[\r\n\0]|(?:^|=)(?:[A-Za-z]:|\/|\\)/.test(a))) block("MCP_TEMPLATE", "mcp", "stdio 只支持预装直接入口和固定无插值参数。")
    }
    add("MCP_REVIEW", "review", "mcp", "请确认目标服务的数据用途或本机程序启动风险。")
  } else block("ASSET_KIND", "candidate", "候选类型与内容不符。")
  if (overflow) findings.push({ ruleId: "REPORT_LIMIT", severity: "block", location: "candidate", line: null, message: "风险项超过报告上限，请缩小或整理包后重新提交。" })
  return { ruleSetVersion: rules.version, contentDigest: assetSha256(canonicalAssetJson(candidate)), checkedAtMs: Date.now(), verdict: blocked ? "blocked" : "pass", findings }
}
