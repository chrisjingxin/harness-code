package workbench.collaboration.interfaces.http;

import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * 模块：受保护 HTTP 路由目录与匹配引擎 (RouteCatalog)
 *
 * <p>【功能定义】
 * 统一定义协作服务对外开放的所有合法 HTTP 路由白名单清单。
 * 针对每个端点精确绑定其支持的 HTTP Methods、认证主体要求（PUBLIC 公开、USER 用户会话）、
 * 最大允许请求体字节上限（maxBody）以及 URL Query 参数严格正则校验规则。
 * 遵循严格白名单原则：未在此目录声明的路径一律视为 404；已知路径上的未知或非法格式参数一律视为 400。
 *
 * <p>【协作边界】
 * - 上游调用方：BoundaryFilter、WebSecurityConfig。
 * - 下游依赖方：无外部依赖。
 */
public final class RouteCatalog {

    /** 认证主体类型要求 */
    public enum Auth { PUBLIC, USER }

    /** 单个路由规格定义 */
    public record Route(String pattern, Set<String> methods, Auth auth, int maxBody, Map<String, Pattern> query) {
        /** 只有这一条具名内容路径允许二进制；其他路由仍严格要求JSON。 */
        public boolean acceptsBinary(String method) {
            return "PUT".equals(method) && pattern.equals("/api/v1/workspaces/{workspaceId}/projects/{projectId}/attachments/{attachmentId}/content");
        }
    }

    /** 路由匹配命中结果 */
    public record Match(Route route, Map<String, String> path) {
        /** 强校验路径中捕获的业务标识变量：userId 为 32 位无横杠 UUID，其余实体标识为标准 UUID */
        public boolean hasValidPathIds() {
            return path.entrySet().stream().allMatch(entry ->
                ("userId".equals(entry.getKey()) ? USER_ID : ID).asMatchPredicate().test(entry.getValue()));
        }
    }

    private static final Pattern ID = Pattern.compile("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}");
    private static final Pattern USER_ID = Pattern.compile("[0-9a-f]{32}");
    private static final Pattern LIMIT = Pattern.compile("[1-9][0-9]{0,2}");
    private static final Pattern SEQUENCE = Pattern.compile("[0-9]{1,19}");
    private static final Map<String, Pattern> NONE = Map.of();
    private static final Map<String, Pattern> REPOSITORY_PAGE = Map.of("status", Pattern.compile("active|archived"));
    private static final Map<String, Pattern> CONVERSATION_PAGE = Map.of("ownerId", USER_ID, "status", Pattern.compile("idle|running|waiting_approval|error"));
    private static final Map<String, Pattern> HISTORY_PAGE = Map.of("afterSequence", SEQUENCE, "limit", Pattern.compile("[1-9][0-9]{0,2}"));

    private static final Map<String, Pattern> ID_PAGE = Map.of("afterId", ID, "limit", LIMIT);
    private static final Map<String, Pattern> TASK_PAGE = Map.of("afterId", ID, "limit", LIMIT,
            "assignee", Pattern.compile("me"), "creator", Pattern.compile("me"),
            "status", Pattern.compile("todo|doing|review|done|cancelled"));
    private static final Map<String, Pattern> KNOWLEDGE_PAGE = Map.of("afterId", ID, "limit", LIMIT,
            "category", Pattern.compile(".{1,80}"), "q", Pattern.compile(".{1,200}"),
            "level", Pattern.compile("rule|experience|term"), "scopeMode", Pattern.compile("all|applicable"),
            "repositoryIds", Pattern.compile(ID.pattern()+"(,"+ID.pattern()+"){0,19}"));
    private static final Map<String, Pattern> PROPOSAL_PAGE=Map.of("view",Pattern.compile("mine|review"),"status",Pattern.compile("draft|submitted|returned|published|withdrawn"),"afterId",ID,"limit",LIMIT);
    private static final Map<String, Pattern> EVENT_PAGE=Map.of("afterId",SEQUENCE,"limit",LIMIT);
    private static final Map<String, Pattern> NOTIFICATION_PAGE = Map.of("afterId", SEQUENCE, "limit", LIMIT);
    private static final Map<String, Pattern> INBOX_PAGE = Map.of(
            "bucket", Pattern.compile("action_required|sent|resolved"),
            "category", Pattern.compile("[a-z][a-z0-9_]{0,63}"),
            "workspaceId", ID,
            "limit", LIMIT
    );

    private final List<Route> routes = List.of(
            new Route("/api/v1/workspaces/{workspaceId}/team-assets",Set.of("GET"),Auth.USER,0,Map.of("kind",Pattern.compile("skill|mcp"),"q",Pattern.compile(".{1,200}"),"state",Pattern.compile("published|withdrawn"),"scopeMode",Pattern.compile("all|applicable"),"repositoryIds",Pattern.compile(ID.pattern()+"(,"+ID.pattern()+"){0,19}"),"afterId",ID,"limit",LIMIT)),
            new Route("/api/v1/workspaces/{workspaceId}/team-assets/resolve",Set.of("POST"),Auth.USER,65536,NONE),
            new Route("/api/v1/workspaces/{workspaceId}/team-assets/{assetId}",Set.of("GET"),Auth.USER,0,NONE),
            new Route("/api/v1/workspaces/{workspaceId}/team-assets/{assetId}/versions",Set.of("GET"),Auth.USER,0,ID_PAGE),
            new Route("/api/v1/workspaces/{workspaceId}/team-assets/{assetId}/versions/{versionId}",Set.of("GET"),Auth.USER,0,NONE),
            new Route("/api/v1/workspaces/{workspaceId}/team-assets/{assetId}/withdraw",Set.of("POST"),Auth.USER,16384,NONE),
            new Route("/api/v1/workspaces/{workspaceId}/team-asset-proposals",Set.of("GET","POST"),Auth.USER,2097152,PROPOSAL_PAGE),
            new Route("/api/v1/workspaces/{workspaceId}/team-asset-proposals/{proposalId}",Set.of("GET","PATCH"),Auth.USER,2097152,EVENT_PAGE),
            new Route("/api/v1/workspaces/{workspaceId}/team-asset-proposals/{proposalId}/submit",Set.of("POST"),Auth.USER,16384,NONE),
            new Route("/api/v1/workspaces/{workspaceId}/team-asset-proposals/{proposalId}/withdraw",Set.of("POST"),Auth.USER,16384,NONE),
            new Route("/api/v1/workspaces/{workspaceId}/team-asset-proposals/{proposalId}/review",Set.of("POST"),Auth.USER,65536,NONE),
            new Route("/health", Set.of("GET"), Auth.PUBLIC, 0, NONE),
            new Route("/api/v1/meta", Set.of("GET"), Auth.PUBLIC, 0, NONE),
            new Route("/api/v1/auth/csrf", Set.of("GET"), Auth.PUBLIC, 0, NONE),
            new Route("/api/v1/auth/demo-users", Set.of("GET"), Auth.PUBLIC, 0, NONE),
            new Route("/api/v1/auth/demo-login", Set.of("POST"), Auth.PUBLIC, 16384, NONE),
            new Route("/api/v1/auth/logout", Set.of("POST"), Auth.PUBLIC, 0, NONE),
            new Route("/api/v1/auth/me", Set.of("GET"), Auth.USER, 0, NONE),
            new Route("/api/v1/workspaces", Set.of("GET"), Auth.USER, 0, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/members", Set.of("GET", "POST"), Auth.USER, 16384, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/access", Set.of("GET"), Auth.USER, 0, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/members/{userId}/role", Set.of("PATCH"), Auth.USER, 16384, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/members/{userId}/removal-preview", Set.of("GET"), Auth.USER, 0,
                Map.of("afterId", Pattern.compile("^(project|task|repository):[0-9a-f-]{36}$"), "previewVersion", Pattern.compile("^[0-9a-f]{64}$"), "limit", LIMIT)),
            new Route("/api/v1/workspaces/{workspaceId}/members/{userId}/removal", Set.of("POST"), Auth.USER, 65536, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/projects", Set.of("GET", "POST"), Auth.USER, 16384, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}", Set.of("GET", "PATCH"), Auth.USER, 16384, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/members", Set.of("GET", "POST"), Auth.USER, 16384, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/members/{userId}", Set.of("DELETE"), Auth.USER, 0, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/repositories", Set.of("GET"), Auth.USER, 0, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/repositories/{repositoryId}", Set.of("PUT", "DELETE"), Auth.USER, 0, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/repositories", Set.of("GET", "POST"), Auth.USER, 16384, REPOSITORY_PAGE),
            new Route("/api/v1/workspaces/{workspaceId}/repositories/{repositoryId}", Set.of("GET", "PATCH"), Auth.USER, 16384, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/conversations", Set.of("GET", "POST"), Auth.USER, 16384, CONVERSATION_PAGE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/conversations/{conversationId}", Set.of("GET"), Auth.USER, 0, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/conversations/{conversationId}/history", Set.of("GET"), Auth.USER, 0, HISTORY_PAGE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/snapshots", Set.of("POST"), Auth.USER, 16384, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/snapshots/{snapshotId}", Set.of("GET"), Auth.USER, 0, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/tasks", Set.of("GET", "POST"), Auth.USER, 16384, TASK_PAGE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/tasks/{taskId}", Set.of("GET", "PATCH"), Auth.USER, 16384, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/tasks/{taskId}/transitions", Set.of("POST"), Auth.USER, 65536, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/tasks/{taskId}/conversation", Set.of("PUT"), Auth.USER, 4096, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/attachments", Set.of("GET", "POST"), Auth.USER, 4096,
                    Map.of("afterId", ID, "limit", LIMIT, "sourceConversationId", ID)),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/attachments/{attachmentId}", Set.of("GET", "DELETE"), Auth.USER, 0, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/attachments/{attachmentId}/content", Set.of("GET", "PUT"), Auth.USER, 20971520, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/tasks/{taskId}/submissions", Set.of("GET"), Auth.USER, 0,
                    Map.of("afterNumber", Pattern.compile("[1-9][0-9]{0,15}"), "limit", LIMIT)),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/tasks/{taskId}/submissions/{submissionId}", Set.of("GET"), Auth.USER, 0, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/knowledge", Set.of("GET", "POST"), Auth.USER, 131072, KNOWLEDGE_PAGE),
            new Route("/api/v1/workspaces/{workspaceId}/knowledge/{knowledgeId}", Set.of("GET", "PUT", "DELETE"), Auth.USER, 131072,
                    Map.of("expectedVersion", SEQUENCE, "requestId", ID)),
            new Route("/api/v1/workspaces/{workspaceId}/knowledge/{knowledgeId}/versions", Set.of("GET"), Auth.USER, 0, ID_PAGE),
            new Route("/api/v1/workspaces/{workspaceId}/knowledge/{knowledgeId}/versions/{versionId}", Set.of("GET"), Auth.USER, 0, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/knowledge-proposals", Set.of("GET","POST"), Auth.USER, 131072, PROPOSAL_PAGE),
            new Route("/api/v1/workspaces/{workspaceId}/knowledge-proposals/{proposalId}", Set.of("GET","PUT"), Auth.USER, 131072, EVENT_PAGE),
            new Route("/api/v1/workspaces/{workspaceId}/knowledge-proposals/{proposalId}/events", Set.of("GET"), Auth.USER, 0, EVENT_PAGE),
            new Route("/api/v1/workspaces/{workspaceId}/knowledge-proposals/{proposalId}/submit", Set.of("POST"), Auth.USER, 4096, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/knowledge-proposals/{proposalId}/withdraw", Set.of("POST"), Auth.USER, 4096, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/knowledge-proposals/{proposalId}/review", Set.of("POST"), Auth.USER, 131072, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/knowledge/{knowledgeId}/versions/{versionId}/reads", Set.of("POST"), Auth.USER, 4096, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/knowledge/{knowledgeId}/versions/{versionId}/feedback", Set.of("GET","PUT"), Auth.USER, 4096, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/knowledge-reviews", Set.of("GET"), Auth.USER, 0, ID_PAGE),
            new Route("/api/v1/workspaces/{workspaceId}/knowledge/{knowledgeId}/review", Set.of("GET","POST"), Auth.USER, 8192, EVENT_PAGE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/board", Set.of("GET"), Auth.USER, 0, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/notifications", Set.of("GET"), Auth.USER, 0, NOTIFICATION_PAGE),
            new Route("/api/v1/workspaces/{workspaceId}/notifications/stream", Set.of("GET"), Auth.USER, 0, Map.of("afterId", SEQUENCE)),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/conversations/{conversationId}/sync", Set.of("POST"), Auth.USER, 1048576, NONE),
            new Route("/api/v1/workspaces/{workspaceId}/projects/{projectId}/conversations/{conversationId}/stop-sharing", Set.of("POST"), Auth.USER, 0, NONE),
            new Route("/api/v1/me/search", Set.of("POST"), Auth.USER, 65536, NONE),
            new Route("/api/v1/me/inbox", Set.of("GET"), Auth.USER, 0, INBOX_PAGE),
            new Route("/api/v1/me/notifications", Set.of("GET"), Auth.USER, 0, NOTIFICATION_PAGE),
            new Route("/api/v1/me/notifications/stream", Set.of("GET"), Auth.USER, 0, Map.of("afterId", SEQUENCE)),
            new Route("/api/v1/me/notification-preferences", Set.of("GET", "PUT"), Auth.USER, 4096, NONE)
    );

    private record CompiledRoute(
            Route route, String[] segments, boolean[] isParam, String[] paramNames, int paramCount) {}

    private final CompiledRoute[][] buckets;

    public RouteCatalog() {
        Set<String> patterns = new HashSet<>();
        int maxSegs = 0;
        List<CompiledRoute> compiled = new java.util.ArrayList<>(routes.size());
        for (Route route : routes) {
            if (!patterns.add(route.pattern())) {
                throw new IllegalStateException("路由重复登记: " + route.pattern());
            }
            String[] segs = route.pattern().split("/", -1);
            boolean[] isParam = new boolean[segs.length];
            String[] paramNames = new String[segs.length];
            int paramCount = 0;
            for (int i = 0; i < segs.length; i++) {
                String seg = segs[i];
                if (seg.startsWith("{") && seg.endsWith("}")) {
                    isParam[i] = true;
                    paramNames[i] = seg.substring(1, seg.length() - 1);
                    paramCount++;
                }
            }
            maxSegs = Math.max(maxSegs, segs.length);
            compiled.add(new CompiledRoute(route, segs, isParam, paramNames, paramCount));
        }
        @SuppressWarnings("unchecked")
        List<CompiledRoute>[] grouped = new List[maxSegs + 1];
        for (CompiledRoute cr : compiled) {
            int len = cr.segments.length;
            if (grouped[len] == null) {
                grouped[len] = new java.util.ArrayList<>();
            }
            grouped[len].add(cr);
        }
        this.buckets = new CompiledRoute[maxSegs + 1][];
        for (int i = 0; i <= maxSegs; i++) {
            this.buckets[i] = grouped[i] == null ? new CompiledRoute[0] : grouped[i].toArray(CompiledRoute[]::new);
        }
    }

    /**
     * 匹配请求 URL 路径并提取路径参数字典。
     *
     * <p>输入：URI 路径 → 按 `/` 计数定位同段数路由桶 → 零正则段比对 → 匹配成功后按需构造参数 Map。
     *
     * @param path 请求 URI
     * @return 匹配成功返回 Match 结果，未注册路径返回 null
     */
    public Match match(String path) {
        if (path == null) {
            return null;
        }
        int len = path.length();
        int segCount = 1;
        for (int i = 0; i < len; i++) {
            if (path.charAt(i) == '/') {
                segCount++;
            }
        }
        if (segCount >= buckets.length) {
            return null;
        }
        CompiledRoute[] candidates = buckets[segCount];
        if (candidates.length == 0) {
            return null;
        }
        int[] starts = new int[segCount];
        int[] ends = new int[segCount];
        int seg = 0;
        starts[0] = 0;
        for (int i = 0; i < len; i++) {
            if (path.charAt(i) == '/') {
                ends[seg++] = i;
                starts[seg] = i + 1;
            }
        }
        ends[seg] = len;

        for (CompiledRoute cr : candidates) {
            boolean matched = true;
            for (int idx = 0; idx < segCount; idx++) {
                int segStart = starts[idx];
                int segLen = ends[idx] - segStart;
                if (cr.isParam[idx]) {
                    if (segLen == 0) {
                        matched = false;
                        break;
                    }
                } else {
                    String lit = cr.segments[idx];
                    if (segLen != lit.length() || !path.regionMatches(segStart, lit, 0, segLen)) {
                        matched = false;
                        break;
                    }
                }
            }
            if (matched) {
                if (cr.paramCount == 0) {
                    return new Match(cr.route, Map.of());
                }
                Map<String, String> variables = new HashMap<>(Math.max(4, cr.paramCount * 2));
                for (int idx = 0; idx < segCount; idx++) {
                    if (cr.isParam[idx]) {
                        variables.put(cr.paramNames[idx], path.substring(starts[idx], ends[idx]));
                    }
                }
                return new Match(cr.route, variables);
            }
        }
        return null;
    }
}
