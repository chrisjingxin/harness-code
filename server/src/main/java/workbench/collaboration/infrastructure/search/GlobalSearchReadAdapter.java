package workbench.collaboration.infrastructure.search;

import tools.jackson.databind.JsonNode;
import workbench.collaboration.application.port.GlobalSearchReadPort;
import workbench.collaboration.infrastructure.persistence.GlobalSearchMetadataReader;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;

/**
 * 授权范围内的全文候选读取。消息按真实会话 ID 分批限制；知识先有当前发布元数据再查原 ES。
 * Task/standalone 知识只读 SQL。ES 不可用或未重投影时报告状态，不退回 payload match 或扫描消息库。
 */
public final class GlobalSearchReadAdapter implements GlobalSearchReadPort {
    private final GlobalSearchMetadataReader metadata;
    private final ElasticsearchMessageStoreAdapter es;
    public GlobalSearchReadAdapter(GlobalSearchMetadataReader metadata, ElasticsearchMessageStoreAdapter es) { this.metadata = metadata; this.es = es; }

    @Override public Page read(Scope scope, String source, List<String> terms, Position after, int limit) {
        int cap = Math.max(1, Math.min(100, limit));
        if (source.equals("task") || source.equals("knowledge") && es == null)
            return new Page(metadata.sqlPage(scope, source, terms, after, cap), "ready", "");
        var results = new ArrayList<Candidate>();
        if (source.equals("shared_message")) {
            for (var c : scope.conversations().values()) {
                String text = c.title() + "\n" + c.brief();
                var position = new Position(SearchVisibleText.tier(c.title(), c.id(), terms), c.updatedAtMs(), "conversation:" + c.id());
                if ((after == null || position.compareTo(after) > 0) && SearchVisibleText.matches(text, terms))
                    results.add(new Candidate(source, position.key(), c.workspaceId(), c.projectId(), c.id(), null, null, 0, c.title(), text, position));
            }
            if (es == null) return page(results, cap, "unavailable", "当前服务未配置共享消息全文检索。");
        }
        String index = source.equals("knowledge") ? EsMessageRequests.KNOWLEDGE_INDEX : EsMessageRequests.MESSAGE_INDEX;
        try {
            if (!new SearchIndexMaintenance(es).inspect(index).ready()) return page(results, cap, "updating", "搜索索引尚未完成显式准备与重投影。");
            if (source.equals("knowledge")) readKnowledge(scope, terms, after, cap, results);
            else readMessages(scope, terms, after, cap, results);
            return page(results, cap, "ready", "");
        } catch (workbench.collaboration.interfaces.ApiProblem unavailable) {
            return page(results, cap, "unavailable", "全文检索暂时不可用，请稍后重试。");
        }
    }

    private static Page page(List<Candidate> values, int cap, String state, String message) {
        values.sort(ORDER);
        return new Page(List.copyOf(values.subList(0, Math.min(cap, values.size()))), state, message);
    }
    /** 每词的 1/2 字或三字符窗口必须都命中；随后仍核对完整原文，排除 grams 的错误组合。 */
    public static List<Object> gramFilters(List<String> terms) {
        var grams = new LinkedHashSet<String>();
        for (String term : terms) {
            int[] points = term.codePoints().toArray();
            if (points.length <= 3) grams.add(term);
            else for (int i = 0; i <= points.length - 3; i++) grams.add(new String(points, i, 3));
        }
        return grams.stream().map(gram -> (Object) Map.of("term", Map.of("searchText.ngram", gram))).toList();
    }
    private static Map<String, Object> base(List<Object> filters) {
        var dsl = new LinkedHashMap<String, Object>();
        dsl.put("timeout", "800ms"); dsl.put("size", 100); dsl.put("track_total_hits", false);
        filters.add(Map.of("term", Map.of("searchProjectionVersion", SearchIndexMaintenance.VERSION)));
        dsl.put("query", Map.of("bool", Map.of("filter", filters))); return dsl;
    }

    private void readMessages(Scope scope, List<String> terms, Position after, int cap, List<Candidate> out) {
        for (String workspace : scope.workspaces().keySet()) {
            var conversations = scope.conversations().values().stream().filter(c -> c.workspaceId().equals(workspace) && c.full()).sorted(java.util.Comparator.comparing(Conversation::id)).toList();
            for (int offset = 0; offset < conversations.size(); offset += 100) {
                var batch = conversations.subList(offset, Math.min(offset + 100, conversations.size()));
                var exact = batch.stream().filter(c -> SearchVisibleText.tier(c.title(), c.id(), terms) == 0).map(Conversation::id).toList();
                var title = batch.stream().filter(c -> SearchVisibleText.tier(c.title(), c.id(), terms) == 1).map(Conversation::id).toList();
                var filters = new ArrayList<Object>(gramFilters(terms));
                filters.add(Map.of("term", Map.of("workspaceId", workspace)));
                filters.add(Map.of("terms", Map.of("conversationId", batch.stream().map(Conversation::id).toList())));
                var dsl = base(filters);
                dsl.put("sort", List.of(Map.of("_script", Map.of("type", "number", "order", "asc", "script", Map.of("lang", "painless",
                                "source", "params.exact.contains(doc['conversationId'].value) ? 0 : params.title.contains(doc['conversationId'].value) ? 1 : 2",
                                "params", Map.of("exact", exact, "title", title)))), Map.of("occurredAtMs", "desc"), Map.of("messageId", "asc")));
                if (after != null) dsl.put("search_after", List.of(after.tier(), after.updatedAtMs(),
                        after.key().startsWith("message:") ? after.key().substring(8) : ""));
                int found = 0;
                for (;;) {
                    var hits = es.searchExecute(es.requests().globalSearch(EsMessageRequests.MESSAGE_INDEX, workspace, dsl)).path("hits").path("hits");
                    if (!hits.isArray() || hits.isEmpty()) break;
                    for (var hit : hits) {
                        var raw = hit.path("_source");
                        var conversation = scope.conversations().get(raw.path("conversationId").asString(""));
                        if (conversation == null || !workspace.equals(raw.path("workspaceId").asString()) || !conversation.full()) continue;
                        long sequence = raw.path("sequence").asLong();
                        if (sequence < 1 || sequence > conversation.syncedSequence()) continue;
                        String text = SearchVisibleText.message(raw.path("type").asString(""), raw.path("payload").asString(""));
                        if (!SearchVisibleText.matches(text, terms)) continue;
                        var position = new Position(SearchVisibleText.tier(conversation.title(), conversation.id(), terms), raw.path("occurredAtMs").asLong(), "message:" + raw.path("messageId").asString());
                        if (after != null && position.compareTo(after) <= 0) continue;
                        out.add(new Candidate("shared_message", position.key(), workspace, conversation.projectId(), conversation.id(), sequence,
                                null, 0, conversation.title(), text, position)); found++;
                    }
                    if (found >= cap || hits.size() < 100) break;
                    dsl.put("search_after", sortValues(hits.get(hits.size() - 1).path("sort")));
                }
            }
        }
    }
    private void readKnowledge(Scope scope, List<String> terms, Position after, int cap, List<Candidate> out) {
        var headers = metadata.knowledgeHeaders(scope, terms).stream().filter(c -> after == null || c.position().compareTo(after) > 0).toList();
        // 元数据已按档位/时间排序；每批只向其真实 Workspace 的 ES 请求最多 100 个发布 ID。
        for (int offset = 0; offset < headers.size() && out.size() < cap; offset += 100) {
            var batch = headers.subList(offset, Math.min(offset + 100, headers.size()));
            var byId = new LinkedHashMap<String, Candidate>(); batch.forEach(item -> byId.put(item.objectId(), item));
            for (String workspace : batch.stream().map(Candidate::workspaceId).distinct().toList()) {
                var filters = new ArrayList<Object>(gramFilters(terms));
                filters.add(Map.of("term", Map.of("workspaceId.keyword", workspace)));
                filters.add(Map.of("term", Map.of("archived", false)));
                filters.add(Map.of("terms", Map.of("knowledgeId.keyword", batch.stream().filter(c -> c.workspaceId().equals(workspace)).map(Candidate::objectId).toList())));
                var dsl = base(filters); dsl.put("sort", List.of(Map.of("knowledgeId.keyword", "asc")));
                var hits = es.searchExecute(es.requests().globalSearch(EsMessageRequests.KNOWLEDGE_INDEX, workspace, dsl)).path("hits").path("hits");
                for (var hit : hits) {
                    var raw = hit.path("_source"); var header = byId.get(raw.path("knowledgeId").asString(""));
                    if (header == null || !header.workspaceId().equals(workspace) || !workspace.equals(raw.path("workspaceId").asString()) || header.version() != raw.path("version").asLong()) continue;
                    String text = SearchVisibleText.document(EsMessageRequests.KNOWLEDGE_INDEX, raw);
                    if (!SearchVisibleText.matches(text, terms)) continue;
                    out.add(new Candidate("knowledge", header.key(), workspace, null, header.objectId(), null, header.versionId(), header.version(), header.title(), text, header.position()));
                }
            }
        }
    }
    private static List<Object> sortValues(JsonNode values) {
        var result = new ArrayList<Object>();
        for (var value : values) result.add(value.isNumber() ? value.asLong() : value.asString());
        return result;
    }
}
