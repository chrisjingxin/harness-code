package workbench.collaboration.infrastructure.search;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import workbench.collaboration.interfaces.ApiProblem;
import workbench.collaboration.interfaces.dto.GlobalSearchDtos.SearchMatchRange;

import java.text.Normalizer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * Java 搜索唯一业务文字抽取器：原 payload 白名单 → NFKC/小写 → 字面 AND → 原文短片段。
 * 写入、显式重投影和查询复核都调用这里；不递归搜索 JSON、引用材料或附件路径。
 */
public final class SearchVisibleText {
    private static final JsonMapper JSON = JsonMapper.builder().build();
    private static final Pattern GRAPHEME = Pattern.compile("\\X");
    private SearchVisibleText() {}
    public static String normalize(String text) { return Normalizer.normalize(text, Normalizer.Form.NFKC).toLowerCase(Locale.ROOT); }
    /** 按规范化后字符数检查；不会把关键词作为 ES DSL 或 SQL 通配符。 */
    public static List<String> terms(String input) {
        if (input == null) throw new ApiProblem(400, "INVALID_REQUEST");
        String query = normalize(input.strip());
        var words = new LinkedHashSet<>(Arrays.asList(query.split("(?U)\\s+")));
        if (query.isBlank() || query.codePointCount(0, query.length()) > 128 || words.size() > 8) throw new ApiProblem(400, "INVALID_REQUEST");
        return List.copyOf(words);
    }
    public static boolean matches(String text, List<String> terms) {
        String value = normalize(text);
        return terms.stream().allMatch(value::contains);
    }
    /** 畸形 payload 不入索引，也不退回原 JSON 串。 */
    public static String message(String type, String payload) {
        try {
            JsonNode value = JSON.readTree(payload);
            if (!value.isObject()) return "";
            if (type.equals("user") || type.equals("assistant")) return value.path("text").isString() ? value.path("text").asString() : "";
            if (type.equals("tool_summary")) {
                var parts = new ArrayList<String>();
                for (String key : List.of("label", "name", "summary")) if (value.path(key).isString()) parts.add(value.path(key).asString());
                return String.join("\n", parts);
            }
        } catch (RuntimeException invalid) { /* 不把损坏的载荷或隐藏字段当作正文。 */ }
        return "";
    }
    /** 从三张既有索引的原文生成唯一投影，投影版本用于显式检查覆盖。 */
    public static String document(String index, JsonNode source) {
        return switch (index) {
            case EsMessageRequests.MESSAGE_INDEX -> message(source.path("type").asString(""), source.path("payload").asString(""));
            case EsMessageRequests.CONVERSATION_INDEX -> source.path("title").asString("") + "\n" + source.path("briefText").asString("");
            case EsMessageRequests.KNOWLEDGE_INDEX -> source.path("termKey").asString("") + "\n" + source.path("title").asString("") + "\n" + source.path("text").asString("");
            default -> throw new IllegalArgumentException("未知搜索索引");
        };
    }
    public static int tier(String title, String id, List<String> terms) {
        String query = String.join(" ", terms), normalized = normalize(title);
        return normalized.equals(query) || normalize(id).equals(query) ? 0 : matches(title, terms) ? 1 : 2;
    }
    public record Excerpt(String snippet, List<SearchMatchRange> matchRanges) {}

    /** 高亮使用原文 UTF-16 半开区间；规范化扩张/组合字符不直接当作原文偏移。 */
    public static Excerpt excerpt(String text, List<String> terms) {
        var normalized = new StringBuilder();
        var starts = new ArrayList<Integer>(); var ends = new ArrayList<Integer>();
        var matcher = GRAPHEME.matcher(text);
        while (matcher.find()) {
            String part = normalize(matcher.group()); normalized.append(part);
            for (int i = 0; i < part.length(); i++) { starts.add(matcher.start()); ends.add(matcher.end()); }
        }
        var ranges = new ArrayList<SearchMatchRange>();
        for (String term : terms) {
            int position = normalized.indexOf(term);
            if (position >= 0) ranges.add(new SearchMatchRange(starts.get(position), ends.get(position + term.length() - 1)));
        }
        ranges.sort(java.util.Comparator.comparingInt(SearchMatchRange::start));
        int first = ranges.isEmpty() ? 0 : ranges.getFirst().start();
        int startPoint = Math.max(0, text.codePointCount(0, first) - 40);
        int start = text.offsetByCodePoints(0, startPoint);
        int end = text.offsetByCodePoints(start, Math.min(160, text.codePointCount(start, text.length())));
        var visible = new ArrayList<SearchMatchRange>();
        for (var range : ranges) {
            if (range.start() >= end || range.end() <= start) continue;
            var next = new SearchMatchRange(Math.max(start, range.start()) - start, Math.min(end, range.end()) - start);
            if (!visible.isEmpty() && next.start() <= visible.getLast().end()) {
                var previous = visible.removeLast(); visible.add(new SearchMatchRange(previous.start(), Math.max(previous.end(), next.end())));
            } else visible.add(next);
        }
        return new Excerpt(text.substring(start, end), List.copyOf(visible));
    }
}
