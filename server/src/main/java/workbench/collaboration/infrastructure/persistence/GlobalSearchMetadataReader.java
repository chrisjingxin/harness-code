package workbench.collaboration.infrastructure.persistence;

import org.springframework.jdbc.core.JdbcTemplate;
import workbench.collaboration.application.port.GlobalSearchReadPort.*;
import workbench.collaboration.application.port.GlobalSearchReadPort;
import workbench.collaboration.infrastructure.search.SearchVisibleText;
import workbench.collaboration.interfaces.ApiProblem;

import javax.sql.DataSource;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.PriorityQueue;

/**
 * 搜索专用只读 SQL：当前账号/团队/Project 成员 JOIN → 真实范围 → 有限候选/版本复核。
 * 与 ProjectAccessPolicy 的在册、Project active 成员口径一致；不跨 ES I/O 持团队锁。
 * 不写 TaskStore、成员或知识。查询正文不会保存到数据库。
 */
public final class GlobalSearchMetadataReader implements GlobalSearchReadPort.Metadata {
    private final JdbcTemplate jdbc;
    public GlobalSearchMetadataReader(DataSource source) { jdbc = new JdbcTemplate(source); }
    private static long time(ResultSet row, String name) throws SQLException { return row.getTimestamp(name).getTime(); }

    @Override public Scope scope(String actor, String workspaceId, String projectId) {
        if (jdbc.queryForObject("SELECT COUNT(*) FROM wb_user WHERE user_id=? AND enabled=1", Integer.class, actor) != 1)
            throw new ApiProblem(401, "AUTHENTICATION_REQUIRED");
        var workspaces = new LinkedHashMap<String, Workspace>();
        jdbc.query("SELECT w.workspace_id,w.name,w.access_version,m.version FROM wb_workspace w "
                + "JOIN wb_workspace_member m ON m.workspace_id=w.workspace_id AND m.user_id=? AND m.status=1 "
                + "WHERE (? IS NULL OR w.workspace_id=?) ORDER BY w.workspace_id", row -> {
            var item = new Workspace(row.getString("workspace_id"), row.getString("name"), row.getLong("access_version"), row.getLong("version"));
            workspaces.put(item.id(), item);
        }, actor, workspaceId, workspaceId);
        if (workspaceId != null && !workspaces.containsKey(workspaceId)) throw new ApiProblem(404, "RESOURCE_NOT_FOUND");
        var projects = new LinkedHashMap<String, Project>();
        jdbc.query("SELECT p.project_id,p.workspace_id,p.name,p.version,pm.updated_at FROM wb_project p "
                + "JOIN wb_workspace_member wm ON wm.workspace_id=p.workspace_id AND wm.user_id=? AND wm.status=1 "
                + "JOIN wb_project_member pm ON pm.project_id=p.project_id AND pm.user_id=wm.user_id AND pm.status=1 "
                + "WHERE (? IS NULL OR p.workspace_id=?) AND (? IS NULL OR p.project_id=?) ORDER BY p.project_id", row -> {
            var item = new Project(row.getString("project_id"), row.getString("workspace_id"), row.getString("name"), row.getLong("version"), time(row, "updated_at"));
            if (workspaces.containsKey(item.workspaceId())) projects.put(item.id(), item);
        }, actor, workspaceId, workspaceId, projectId, projectId);
        if (projectId != null && !projects.containsKey(projectId)) throw new ApiProblem(404, "RESOURCE_NOT_FOUND");
        var conversations = new LinkedHashMap<String, Conversation>();
        // 先取得可读 Project 的真实会话 ID，不能只靠 ES routing/workspace 成员过滤正文。
        jdbc.query("SELECT c.* FROM wb_conversation c "
                + "JOIN wb_project p ON p.project_id=c.project_id AND p.workspace_id=c.workspace_id "
                + "JOIN wb_workspace_member wm ON wm.workspace_id=p.workspace_id AND wm.user_id=? AND wm.status=1 "
                + "JOIN wb_project_member pm ON pm.project_id=p.project_id AND pm.user_id=wm.user_id AND pm.status=1 "
                + "WHERE (? IS NULL OR p.workspace_id=?) AND (? IS NULL OR p.project_id=?) ORDER BY c.conversation_id", row -> {
            var item = new Conversation(row.getString("conversation_id"), row.getString("workspace_id"), row.getString("project_id"),
                    row.getString("title"), row.getString("brief_text"), row.getInt("share_mode") == 1, row.getInt("share_status") == 2,
                    row.getLong("synced_sequence"), time(row, "updated_at"));
            if (projects.containsKey(item.projectId())) conversations.put(item.id(), item);
        }, actor, workspaceId, workspaceId, projectId, projectId);
        return new Scope(actor, java.util.Map.copyOf(workspaces), java.util.Map.copyOf(projects), java.util.Map.copyOf(conversations));
    }

    @Override public Candidate recheck(Scope current, Candidate candidate) {
        if (!current.workspaces().containsKey(candidate.workspaceId())) return null;
        if (candidate.source().equals("shared_message")) {
            var conversation = current.conversations().get(candidate.objectId());
            if (conversation == null || !conversation.workspaceId().equals(candidate.workspaceId()) || !conversation.projectId().equals(candidate.projectId())) return null;
            if (candidate.sequence() != null) return conversation.full() && candidate.sequence() > 0 && candidate.sequence() <= conversation.syncedSequence() ? candidate : null;
            return new Candidate(candidate.source(), candidate.key(), conversation.workspaceId(), conversation.projectId(), conversation.id(), null, null, 0,
                    conversation.title(), conversation.title() + "\n" + conversation.brief(), candidate.position());
        }
        if (candidate.source().equals("task")) {
            if (!current.projects().containsKey(candidate.projectId())) return null;
            var found = jdbc.query("SELECT task_id,project_id,title,version,updated_at FROM wb_task WHERE task_id=? AND project_id=?", (row, number) ->
                    new Candidate("task", candidate.key(), candidate.workspaceId(), row.getString("project_id"), row.getString("task_id"), null, null,
                            row.getLong("version"), row.getString("title"), row.getString("title") + "\n" + row.getString("task_id"), candidate.position()), candidate.objectId(), candidate.projectId());
            return found.isEmpty() || found.getFirst().version() != candidate.version() ? null : found.getFirst();
        }
        var found = jdbc.query("SELECT i.version,i.current_version_id,i.term_key,v.title,v.text FROM wb_knowledge_item i "
                + "JOIN wb_knowledge_version v ON v.version_id=i.current_version_id AND v.knowledge_id=i.knowledge_id "
                + "WHERE i.knowledge_id=? AND i.workspace_id=? AND i.archived=0", (row, number) ->
                new Candidate("knowledge", candidate.key(), candidate.workspaceId(), null, candidate.objectId(), null, row.getString("current_version_id"),
                        row.getLong("version"), row.getString("title"), row.getString("title") + "\n" + row.getString("term_key") + "\n" + row.getString("text"), candidate.position()), candidate.objectId(), candidate.workspaceId());
        return found.isEmpty() || found.getFirst().version() != candidate.version() ? null : found.getFirst();
    }

    /** 只读已发布知识元数据，给 ES 候选确定当前版本和稳定时间顺序；不下载正文作备用全文搜索。 */
    public List<Candidate> knowledgeHeaders(Scope scope, List<String> terms) {
        var result = new ArrayList<Candidate>();
        jdbc.query("SELECT i.* FROM wb_knowledge_item i JOIN wb_workspace_member m ON m.workspace_id=i.workspace_id "
                + "AND m.user_id=? AND m.status=1 WHERE i.archived=0", (org.springframework.jdbc.core.RowCallbackHandler) row -> {
            String workspace = row.getString("workspace_id");
            if (!scope.workspaces().containsKey(workspace)) return;
            String id = row.getString("knowledge_id"), title = row.getString("title"), term = row.getString("term_key");
            result.add(new Candidate("knowledge", "knowledge:" + id, workspace, null, id, null, row.getString("current_version_id"),
                    row.getLong("version"), title, term, new Position(SearchVisibleText.tier(title, term, terms), time(row, "updated_at"), "knowledge:" + id)));
        }, scope.actor());
        result.sort(GlobalSearchReadPort.ORDER); return List.copyOf(result);
    }

    /** SQL 仅扫描已授权标题/编号或已发布知识。边读边保留本页最佳候选，不装入整表正文。
     * NFKC 在 Java 统一完成，避免 MySQL collation 对全角、组合字或标点产生不同匹配语义。 */
    public List<Candidate> sqlPage(Scope scope, String source, List<String> terms, Position after, int limit) {
        var best = new PriorityQueue<Candidate>(limit + 1, GlobalSearchReadPort.ORDER.reversed());
        String sql = source.equals("task")
                ? "SELECT t.task_id AS object_id,t.project_id,p.workspace_id,t.title,t.title AS text,t.version,t.updated_at,'' AS version_id,t.task_id AS identifier "
                    + "FROM wb_task t JOIN wb_project p ON p.project_id=t.project_id "
                    + "JOIN wb_project_member pm ON pm.project_id=p.project_id AND pm.user_id=? AND pm.status=1 "
                    + "JOIN wb_workspace_member wm ON wm.workspace_id=p.workspace_id AND wm.user_id=pm.user_id AND wm.status=1"
                : "SELECT i.knowledge_id AS object_id,NULL AS project_id,i.workspace_id,i.title,v.text,i.version,i.updated_at,i.current_version_id AS version_id,i.term_key AS identifier "
                    + "FROM wb_knowledge_item i JOIN wb_knowledge_version v ON v.version_id=i.current_version_id AND v.knowledge_id=i.knowledge_id "
                    + "JOIN wb_workspace_member wm ON wm.workspace_id=i.workspace_id AND wm.user_id=? AND wm.status=1 WHERE i.archived=0";
        jdbc.query(connection -> {
            var statement = connection.prepareStatement(sql, ResultSet.TYPE_FORWARD_ONLY, ResultSet.CONCUR_READ_ONLY);
            statement.setString(1, scope.actor()); statement.setFetchSize(Integer.MIN_VALUE); statement.setQueryTimeout(2);
            return statement;
        }, (org.springframework.jdbc.core.RowCallbackHandler) row -> {
            String workspaceId = row.getString("workspace_id"), projectId = row.getString("project_id");
            if (!scope.workspaces().containsKey(workspaceId) || projectId != null && !scope.projects().containsKey(projectId)) return;
            String id = row.getString("object_id"), title = row.getString("title"), text = row.getString("text"), identifier = row.getString("identifier");
            if (!SearchVisibleText.matches(title + "\n" + identifier + "\n" + text, terms)) return;
            var position = new Position(SearchVisibleText.tier(title, identifier, terms), time(row, "updated_at"), source + ":" + id);
            if (after != null && position.compareTo(after) <= 0) return;
            best.add(new Candidate(source, source + ":" + id, workspaceId, projectId, id, null, row.getString("version_id"),
                    row.getLong("version"), title, source.equals("task") ? title + "\n" + id : text, position));
            if (best.size() > limit) best.poll();
        });
        var result = new ArrayList<>(best); result.sort(GlobalSearchReadPort.ORDER); return List.copyOf(result);
    }
}
