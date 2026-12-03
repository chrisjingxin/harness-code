/** 同一规则/语义夹具也由 Java 执行，检查跨语言结论/摘要与秘密不回显。 */
import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { scanTeamAsset } from "../src/team-assets-validation.js"
import type { TeamAssetCandidate } from "../src/types/team-assets.js"
const fixtures = JSON.parse(await readFile(new URL("../../../contracts/fixtures/team-assets-scan.json", import.meta.url), "utf8")) as Array<{name:string;candidate:TeamAssetCandidate;verdict:string;requiredRuleIds:string[];contentDigest:string}>
for (const fixture of fixtures) test(fixture.name, () => {
  const report=scanTeamAsset(fixture.candidate)
  assert.equal(report.verdict,fixture.verdict)
  assert.equal(report.contentDigest,fixture.contentDigest)
  for(const rule of fixture.requiredRuleIds) assert.ok(report.findings.some(f=>f.ruleId===rule),rule)
  assert.ok(!JSON.stringify(report).includes("synthetic-private-fixture"))
})
