package workbench.collaboration.application.service;

import tools.jackson.databind.json.JsonMapper;
import workbench.collaboration.application.port.GlobalSearchReadPort;
import workbench.collaboration.application.port.GlobalSearchReadPort.*;
import workbench.collaboration.infrastructure.contract.Contracts;
import workbench.collaboration.infrastructure.search.SearchVisibleText;
import workbench.collaboration.interfaces.ApiProblem;
import workbench.collaboration.interfaces.dto.GlobalSearchDtos.*;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;

/**
 * 用户明确关键词搜索：当前成员范围 → 候选 → 当前归属/水位/版本复核 → 最多 20 条/来源的短响应。
 * 无权限缓存、history 拉取或执行动作。网络等待在 SQL 锁之外，返回前再比较成员修订。
 */
public final class GlobalSearchAppService {
    private static final List<String> SOURCES = List.of("shared_message", "knowledge", "task");
    private static final JsonMapper JSON = JsonMapper.builder().build();
    private final GlobalSearchReadPort.Metadata metadata;
    private final GlobalSearchReadPort reader;
    private final Contracts contracts;
    public GlobalSearchAppService(GlobalSearchReadPort.Metadata metadata, GlobalSearchReadPort reader, Contracts contracts) {
        this.metadata = metadata; this.reader = reader; this.contracts = contracts;
    }
    /** rawBody 先经同源 schema，再实施去首尾 128 Unicode 字符/最多 8 词的业务限制。 */
    public String search(String actor, String rawBody) {
        GlobalSearchRequest input;
        try { input = contracts.decode("GlobalSearchRequest", rawBody, GlobalSearchRequest.class); }
        catch (IllegalArgumentException invalid) { throw new ApiProblem(400, "INVALID_REQUEST"); }
        return contracts.encode("GlobalSearchResponse", search(actor, input));
    }
    public GlobalSearchResponse search(String actor, GlobalSearchRequest input) {
        var terms = SearchVisibleText.terms(input.query());
        if (input.projectId() != null && input.workspaceId() == null) throw new ApiProblem(400, "INVALID_REQUEST");
        var selected = input.types() == null ? SOURCES : input.types();
        if (selected.isEmpty() || selected.size() > 3 || !SOURCES.containsAll(selected)
                || selected.stream().distinct().count() != selected.size() || input.cachedSources() != null && input.cachedSources().size() > 100
                || input.after() != null && !selected.contains(input.after().source())) throw new ApiProblem(400, "INVALID_REQUEST");
        var initial = metadata.scope(actor, input.workspaceId(), input.projectId());
        var groups = new ArrayList<CloudSearchGroup>(); var states = new ArrayList<CloudSearchSourceStatus>();
        var accepted = new ArrayList<Candidate>();
        for (String source : selected) {
            if (input.after() != null && !input.after().source().equals(source)) continue;
            String signature = signature(terms, input.workspaceId(), input.projectId(), selected, source);
            Position after = input.after() == null ? null : decodeCursor(input.after().cursor(), signature);
            var found = new ArrayList<CloudSearchHit>();
            String state = "ready", message = "";
            Position lastAccepted = null;
            boolean more = false;
            for (;;) {
                Page page = reader.read(initial, source, terms, after, 21);
                state = page.state(); message = page.message();
                var current = metadata.scope(actor, input.workspaceId(), input.projectId());
                requireSameAccess(initial, current);
                for (var candidate : page.items()) {
                    var valid = metadata.recheck(current, candidate);
                    if (valid == null || !SearchVisibleText.matches(valid.title() + "\n" + valid.text() + "\n" + valid.objectId(), terms)) continue;
                    if (found.size() == 20) { more = true; break; }
                    found.add(hit(current, valid, terms)); accepted.add(valid); lastAccepted = candidate.position();
                }
                if (more || page.items().size() < 21 || !state.equals("ready")) break;
                var next = page.items().getLast().position();
                if (after != null && next.compareTo(after) <= 0) throw new ApiProblem(503, "SERVICE_UNAVAILABLE");
                after = next;
            }
            groups.add(new CloudSearchGroup(source, List.copyOf(found), more ? encodeCursor(signature, lastAccepted) : null));
            states.add(new CloudSearchSourceStatus(source, state, message));
        }
        var current = metadata.scope(actor, input.workspaceId(), input.projectId());
        requireSameAccess(initial, current);
        var refreshed = new java.util.HashMap<String, CloudSearchHit>();
        for (var candidate : accepted) {
            var latest = metadata.recheck(current, candidate);
            if (latest != null && SearchVisibleText.matches(latest.title() + "\n" + latest.text() + "\n" + latest.objectId(), terms))
                refreshed.put(latest.key(), hit(current, latest, terms));
        }
        // 正常简报/水位更新只刷新当前候选，不能当作成员撤权使整次搜索失败。
        groups.replaceAll(group -> new CloudSearchGroup(group.source(), group.items().stream().map(item -> refreshed.get(item.key()))
                .filter(java.util.Objects::nonNull).toList(), group.nextAfter()));
        requireSameAccess(initial, metadata.scope(actor, input.workspaceId(), input.projectId()));
        // 缓存授权仅返回真实 full 会话的三元组，没有命中也不能借此下发正文。
        var cached = (input.cachedSources() == null ? List.<CachedSearchSource>of() : input.cachedSources()).stream().distinct().filter(item -> {
            var c = current.conversations().get(item.conversationId());
            return c != null && c.full() && c.workspaceId().equals(item.workspaceId()) && c.projectId().equals(item.projectId());
        }).toList();
        return new GlobalSearchResponse(List.copyOf(groups), List.copyOf(states), cached, current.workspaces().keySet().stream().sorted().toList());
    }
    private static void requireSameAccess(Scope initial, Scope current) {
        if (!initial.workspaces().keySet().equals(current.workspaces().keySet()) || !initial.projects().keySet().equals(current.projects().keySet()))
            throw new ApiProblem(503, "SERVICE_UNAVAILABLE");
        for (var before : initial.workspaces().values()) {
            var now = current.workspaces().get(before.id());
            if (before.accessVersion() != now.accessVersion() || before.memberVersion() != now.memberVersion()) throw new ApiProblem(503, "SERVICE_UNAVAILABLE");
        }
        for (var before : initial.projects().values()) {
            var now = current.projects().get(before.id());
            if (!before.workspaceId().equals(now.workspaceId()) || before.membershipUpdatedAtMs() != now.membershipUpdatedAtMs())
                throw new ApiProblem(503, "SERVICE_UNAVAILABLE");
        }
        // 会话标题、简报、正常增长的同步水位不是权限版本。每个已选会话仍由 recheck 核对 Project/full/水位。
    }
    private static CloudSearchHit hit(Scope scope, Candidate c, List<String> terms) {
        var excerpt = SearchVisibleText.excerpt(c.text().isEmpty() ? c.title() : c.text(), terms);
        var project = c.projectId() == null ? null : scope.projects().get(c.projectId());
        CloudSearchLocator locator = switch (c.source()) {
            case "shared_message" -> new SharedMessageLocator(c.source(), c.objectId(), c.sequence());
            case "knowledge" -> new KnowledgeLocator(c.source(), c.objectId(), c.versionId());
            case "task" -> new TaskLocator(c.source(), c.objectId());
            default -> throw new IllegalStateException("未知搜索来源");
        };
        return new CloudSearchHit(c.source(), c.key(), c.workspaceId(), scope.workspaces().get(c.workspaceId()).name(), c.projectId(),
                project == null ? null : project.name(), c.title(), c.position().updatedAtMs(), excerpt.snippet(), excerpt.matchRanges(), locator);
    }
    private record Cursor(String signature, int tier, long updatedAtMs, String key) {}
    private static String encodeCursor(String signature, Position position) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(JSON.writeValueAsBytes(new Cursor(signature, position.tier(), position.updatedAtMs(), position.key())));
    }
    private static Position decodeCursor(String encoded, String signature) {
        try {
            if (encoded.length() > 4096) throw new IllegalArgumentException();
            var cursor = JSON.readValue(Base64.getUrlDecoder().decode(encoded), Cursor.class);
            if (!signature.equals(cursor.signature()) || cursor.tier() < 0 || cursor.tier() > 2 || cursor.updatedAtMs() < 0
                    || cursor.key() == null || cursor.key().length() > 240) throw new IllegalArgumentException();
            return new Position(cursor.tier(), cursor.updatedAtMs(), cursor.key());
        } catch (RuntimeException invalid) { throw new ApiProblem(400, "INVALID_REQUEST"); }
    }
    private static String signature(Object... parts) {
        try { return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(JSON.writeValueAsString(parts).getBytes(StandardCharsets.UTF_8))); }
        catch (java.security.NoSuchAlgorithmException impossible) { throw new IllegalStateException(impossible); }
    }
}
