package workbench.collaboration.infrastructure.search;

import tools.jackson.databind.JsonNode;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 既有 ES 索引的显式维护：inspect 只读；prepare 关闭/配置/重开；reproject 分页原地补字段。
 * 普通启动和搜索只可调用 inspect。入口装配必须来自具名管理命令，不得挂到定时任务。
 */
public final class SearchIndexMaintenance {
    public static final int VERSION = 1;
    public static final List<String> INDICES = List.of(EsMessageRequests.MESSAGE_INDEX, EsMessageRequests.CONVERSATION_INDEX, EsMessageRequests.KNOWLEDGE_INDEX);
    /** reproject 每条文档每个派生字段都会调用，构造 JsonMapper 会重建序列化器缓存，必须复用单例。 */
    private static final tools.jackson.databind.json.JsonMapper PROJECTION_JSON = tools.jackson.databind.json.JsonMapper.builder().build();
    private final ElasticsearchMessageStoreAdapter search;
    public SearchIndexMaintenance(ElasticsearchMessageStoreAdapter search) { this.search = search; }
    public record Inspection(boolean prepared, long pendingDocuments) {
        public boolean ready() { return prepared && pendingDocuments == 0; }
    }
    /** 静态结构与覆盖检查不触发任何写操作。pendingDocuments 仅供管理入口，不对用户泄露数量。 */
    public Inspection inspect(String index) {
        check(index);
        JsonNode root = search.searchExchange("GET", index, "", null).path(index);
        var properties = root.path("mappings").path("properties");
        boolean prepared = properties.path("searchText").path("fields").path("ngram").path("analyzer").asString("").equals("wb_search_ngram")
                && properties.path("searchProjectionVersion").path("type").asString("").equals("integer")
                && properties.path("searchTitle").path("type").asString("").equals("keyword")
                && root.path("settings").path("index").path("analysis").path("tokenizer").path("wb_search_ngram").path("max_gram").asInt() == 3;
        if (!prepared) return new Inspection(false, -1);
        var count = search.searchExchange("POST", index, "/_count", Map.of("query", Map.of("bool", Map.of("must_not", List.of(Map.of("term", Map.of("searchProjectionVersion", VERSION)))))));
        return new Inspection(true, count.path("count").asLong(-1));
    }
    public boolean mappingPrepared(String index) {
        check(index);
        var root = search.searchExchange("GET", index, "", null).path(index);
        var properties = root.path("mappings").path("properties");
        return properties.path("searchText").path("fields").path("ngram").path("analyzer").asString("").equals("wb_search_ngram")
                && properties.path("searchProjectionVersion").path("type").asString("").equals("integer")
                && properties.path("searchTitle").path("type").asString("").equals("keyword");
    }
    public static JsonNode projectedDocument(String index, JsonNode original) {
        var result = (tools.jackson.databind.node.ObjectNode) original.deepCopy();
        projection(index, original).forEach((key, value) -> result.set(key, PROJECTION_JSON.valueToTree(value)));
        return result;
    }
    /** 只能在明确维护窗口调用；即使配置失败也尝试重新打开，异常不能伪装准备成功。 */
    public void prepare(String index) {
        check(index);
        search.searchExchange("POST", index, "/_close", Map.of());
        try {
            search.searchExchange("PUT", index, "/_settings", Map.of("index", Map.of("max_ngram_diff", 2,
                    "analysis", Map.of("tokenizer", Map.of("wb_search_ngram", Map.of("type", "ngram", "min_gram", 1, "max_gram", 3)),
                            "analyzer", Map.of("wb_search_ngram", Map.of("type", "custom", "tokenizer", "wb_search_ngram", "filter", List.of("lowercase")))))));
            search.searchExchange("PUT", index, "/_mapping", Map.of("properties", projectionProperties()));
        } finally { search.searchExchange("POST", index, "/_open", Map.of()); }
    }
    public static Map<String, Object> projectionProperties() {
        return Map.of("searchText", Map.of("type", "text", "fields", Map.of("ngram", Map.of("type", "text", "analyzer", "wb_search_ngram"))),
                "searchTitle", Map.of("type", "keyword", "ignore_above", 1024), "searchProjectionVersion", Map.of("type", "integer"));
    }
    /** 原地更新且使用 seq_no/primary_term 比较，维护途中并发新写入不会被旧原文覆盖。 */
    public long reproject(String index) {
        check(index);
        if (!inspect(index).prepared()) throw new IllegalStateException("请先在维护窗口运行 prepare。");
        String scroll = null;
        long updated = 0;
        try {
            JsonNode page = search.searchExchange("POST", index, "/_search?scroll=1m", Map.of("size", 100, "sort", List.of("_doc"), "seq_no_primary_term", true,
                    "query", Map.of("bool", Map.of("must_not", List.of(Map.of("term", Map.of("searchProjectionVersion", VERSION)))))));
            for (;;) {
                scroll = page.path("_scroll_id").asString("");
                var hits = page.path("hits").path("hits");
                if (!hits.isArray() || hits.isEmpty()) break;
                var bulk = new StringBuilder();
                for (var hit : hits) {
                    var source = hit.path("_source");
                    String routing = hit.path("_routing").asString(source.path("workspaceId").asString(""));
                    if (routing.isEmpty()) throw new IllegalStateException("索引文档缺少原 routing，已停止维护。");
                    var operation = new LinkedHashMap<String, Object>();
                    operation.put("_index", index); operation.put("_id", hit.path("_id").asString()); operation.put("routing", routing);
                    operation.put("if_seq_no", hit.path("_seq_no").asLong()); operation.put("if_primary_term", hit.path("_primary_term").asLong());
                    bulk.append(ElasticsearchMessageStoreAdapter.searchJson(Map.of("update", operation))).append('\n');
                    bulk.append(ElasticsearchMessageStoreAdapter.searchJson(Map.of("doc", projection(index, source)))).append('\n');
                }
                updated += search.searchProjectionBulk(index, bulk.toString());
                if (scroll.isEmpty()) throw new IllegalStateException("索引维护游标缺失。");
                page = search.searchScroll(scroll);
            }
            search.searchExchange("POST", index, "/_refresh", Map.of());
            return updated;
        } finally { if (scroll != null && !scroll.isEmpty()) search.clearSearchScroll(scroll); }
    }
    /** 新写入和旧文档维护必须共用业务白名单，不能对整个 payload 序列化串建索引。 */
    public static Map<String, Object> projection(String index, JsonNode source) {
        return Map.of("searchText", SearchVisibleText.normalize(SearchVisibleText.document(index, source)),
                "searchTitle", SearchVisibleText.normalize(source.path("title").asString("")), "searchProjectionVersion", VERSION);
    }
    private static void check(String index) { if (!INDICES.contains(index)) throw new IllegalArgumentException("未知搜索索引"); }
}
