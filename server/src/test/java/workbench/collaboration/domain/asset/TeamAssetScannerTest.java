package workbench.collaboration.domain.asset;

import static org.junit.jupiter.api.Assertions.*;

import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;
import workbench.collaboration.infrastructure.contract.Contracts;
import workbench.collaboration.interfaces.dto.TeamAssetDtos.TeamAssetCandidate;

/** 与 TS 共用真实规则与候选夹具，不复制实现规则生成期望值。 */
class TeamAssetScannerTest {
  @Test
  void sharedRulesAndSafeReports() {
    var contracts = new Contracts();
    var scanner = new TeamAssetScanner(contracts);
    var json = JsonMapper.builder().build();
    for (var fixture :
        json.readTree(contracts.resource("platform/fixtures/team-assets-scan.json"))) {
      String raw = fixture.path("candidate").toString();
      assertTrue(contracts.valid("TeamAssetCandidate", raw), fixture.path("name").asText());
      var report = scanner.scan(json.readValue(raw, TeamAssetCandidate.class));
      assertEquals(
          fixture.path("verdict").asText(), report.verdict(), fixture.path("name").asText());
      assertEquals(fixture.path("contentDigest").asText(), report.contentDigest());
      for (var rule : fixture.path("requiredRuleIds"))
        assertTrue(
            report.findings().stream().anyMatch(f -> f.ruleId().equals(rule.asText())),
            rule.asText());
      assertFalse(json.writeValueAsString(report).contains("synthetic-private-fixture"));
    }
  }
}
