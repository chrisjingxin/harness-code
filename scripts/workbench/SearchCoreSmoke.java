import tools.jackson.databind.json.JsonMapper;
import workbench.collaboration.application.port.GlobalSearchReadPort;
import workbench.collaboration.application.service.GlobalSearchAppService;
import workbench.collaboration.infrastructure.contract.Contracts;
import workbench.collaboration.infrastructure.search.SearchVisibleText;
import workbench.collaboration.interfaces.ApiProblem;
import workbench.collaboration.interfaces.dto.GlobalSearchDtos.*;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;

/** HC-248 叶级检查：同源搜索 DTO 往返、可见文字和返回前撤权；不启动服务或连接数据库/ES。 */
public final class SearchCoreSmoke {
    private static void check(boolean value, String message) { if (!value) throw new AssertionError(message); }
    public static void main(String[] args) throws Exception {
        var json = JsonMapper.builder().build(); var contracts = new Contracts(); int fixtures = 0;
        for (var fixture : json.readTree(Files.readString(Path.of("contracts/fixtures/collaboration.json")))) {
            if (!fixture.path("name").asString().startsWith("search-")) continue;
            String schema = fixture.path("schema").asString(), data = fixture.path("data").toString();
            boolean valid = fixture.path("valid").asBoolean();
            check(contracts.valid(schema, data) == valid, "搜索夹具不一致"); fixtures++;
            if (valid && schema.equals("GlobalSearchRequest")) contracts.encode(schema, json.readValue(data, GlobalSearchRequest.class));
            if (valid && schema.equals("GlobalSearchResponse")) contracts.encode(schema, json.readValue(data, GlobalSearchResponse.class));
        }
        check(SearchVisibleText.message("user", "{\"text\":\"可见幂等\",\"hiddenPrompt\":\"不可搜索哨兵\"}").equals("可见幂等"), "隐藏字段进入正文");
        check(SearchVisibleText.message("status", "{\"text\":\"控制消息\"}").isEmpty(), "控制消息进入正文");
        check(SearchVisibleText.matches("回调 ＡＢＣ %_\"", SearchVisibleText.terms("abc %_\"")), "全角或标点匹配不一致");
        var excerpt = SearchVisibleText.excerpt("😀ＡＢＣ 幂等", SearchVisibleText.terms("abc"));
        var range = excerpt.matchRanges().getFirst();
        check(excerpt.snippet().substring(range.start(), range.end()).equals("ＡＢＣ"), "规范化偏移截错原文");
        var scope = new GlobalSearchReadPort.Scope("actor", Map.of("w", new GlobalSearchReadPort.Workspace("w", "团队", 1, 1)), Map.of(), Map.of());
        boolean[] revoked = {false};
        GlobalSearchReadPort.Metadata metadata = new GlobalSearchReadPort.Metadata() {
            public GlobalSearchReadPort.Scope scope(String actor, String w, String p) { return revoked[0] ? new GlobalSearchReadPort.Scope("actor", Map.of(), Map.of(), Map.of()) : scope; }
            public GlobalSearchReadPort.Candidate recheck(GlobalSearchReadPort.Scope current, GlobalSearchReadPort.Candidate c) { return c; }
        };
        GlobalSearchReadPort reader = (current, source, terms, after, limit) -> { revoked[0] = true; return new GlobalSearchReadPort.Page(List.of(), "ready", ""); };
        try {
            new GlobalSearchAppService(metadata, reader, contracts).search("actor", new GlobalSearchRequest("幂等", null, null, List.of("task"), null, null));
            throw new AssertionError("搜索过程中撤权未撤销结果");
        } catch (ApiProblem expected) { check(expected.status == 503, "撤权终态不正确"); }
        var baseConversation = new GlobalSearchReadPort.Conversation("c", "w", "p", "标题", "原简报", true, false, 2, 10);
        var baseScope = new GlobalSearchReadPort.Scope("actor", scope.workspaces(), Map.of("p", new GlobalSearchReadPort.Project("p", "w", "项目", 1, 1)), Map.of("c", baseConversation));
        boolean[] advanced = {false};
        GlobalSearchReadPort.Metadata growing = new GlobalSearchReadPort.Metadata() {
            public GlobalSearchReadPort.Scope scope(String actor, String w, String p) { return advanced[0] ? new GlobalSearchReadPort.Scope("actor", baseScope.workspaces(), baseScope.projects(),
                    Map.of("c", new GlobalSearchReadPort.Conversation("c", "w", "p", "新标题", "正常更新简报", true, false, 4, 20))) : baseScope; }
            public GlobalSearchReadPort.Candidate recheck(GlobalSearchReadPort.Scope current, GlobalSearchReadPort.Candidate candidate) { return candidate; }
        };
        GlobalSearchReadPort growingReader = (current, source, terms, after, limit) -> { advanced[0] = true; return new GlobalSearchReadPort.Page(List.of(), "ready", ""); };
        new GlobalSearchAppService(growing, growingReader, contracts).search("actor", new GlobalSearchRequest("幂等", null, null, List.of("shared_message"), null, null));
        System.out.println("HC-248 Java core passed: search fixtures=" + fixtures + ", visible-text, Unicode offsets, access recheck, normal watermark growth");
    }
}
