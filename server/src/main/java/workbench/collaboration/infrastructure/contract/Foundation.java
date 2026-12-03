package workbench.collaboration.infrastructure.contract;

import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import workbench.collaboration.domain.identity.IdentityRepository;
import workbench.collaboration.domain.identity.Org;
import workbench.collaboration.domain.identity.User;
import workbench.collaboration.domain.identity.UserOrg;
import workbench.collaboration.domain.identity.Workspace;
import workbench.collaboration.domain.identity.WorkspaceMember;

import javax.sql.DataSource;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.Map;
import java.util.UUID;

/**
 * 模块：数据库基础设施校验与运维引导 (Foundation)
 *
 * <p>【功能定义】
 * 负责 TDSQL 底层数据库结构的启动期只读核对，以及演示环境数据初始化。
 * 本服务从不执行任何 DDL——库表结构唯一来源是 classpath:db/schema.sql，由运维手工建库。
 *
 * <p>【核心架构底线与校验规则 (Invariants)】
 * 1. 核对当前 38 张控制面表（身份、HC-211 组织与会话、HC-212 协作增量、HC-246 通知、HC-241 知识治理及 HC-247 附件交付）：
 *    - 完整集合见 REQUIRED_TABLES，与唯一 schema.sql 对齐；
 *    - 引擎必须为 InnoDB，字符集必须为 utf8mb4；
 *    - 每张业务表必须拥有物理自增主键 bigint unsigned id (PRI auto_increment)；
 *      业务标识列带实体前缀（wb_user.user_id 为 CHAR(32) 唯一索引，wb_project.project_id 等为 CHAR(36) 唯一索引）；
 *    - 抽查新语义关键列：wb_repository.remote_url_sha256、
 *      wb_conversation 的 owner/status/brief/synced_sequence/brief_updated_at 等；
 *    - 团队规范落库形态：时间列 DATETIME(3)（*_at，应用当前时区），状态列 TINYINT；未知审核时间按 canonical DDL 保留 NULL。
 * 2. 彻底移除旧模型残留：
 *    - 绝不允许出现历史流水表（wb_message、wb_execution 系列、wb_request_receipt、
 *      wb_device_request、wb_outbox_event）；
 *    - 绝不允许出现旧协作模型表 wb_device_project、wb_handoff、wb_message_reference；
 *    - 首版按用户登录上传，旧 wb_device 与 wb_local_repo_binding 表必须退出；
 *    - wb_conversation 不得再有 current_user_id/active_execution_id/next_sequence/created_by_user_id 旧列；
 *    - 全表不得残留旧 *_at_ms BIGINT 时间列（已迁移为 *_at DATETIME(3)）。
 *    一旦探测到残留立即拒绝服务启动。
 *
 * <p>【协作边界】
 * - 上游调用方：Application 启动引导器、ServerConfiguration。
 * - 下游依赖方：JdbcTemplate、IdentityRepository。
 */
public final class Foundation {

    /** 必须存在的 38 张控制面表 */
    private static final List<String> REQUIRED_TABLES = List.of(
            "wb_user", "wb_user_org", "wb_org", "wb_workspace", "wb_workspace_member", "wb_workspace_request",
            "wb_repository", "wb_project", "wb_project_member", "wb_project_repository",
            "wb_conversation", "wb_conversation_repository", "wb_snapshot",
            "wb_task", "wb_task_transition", "wb_task_link", "wb_task_request",
            "wb_project_attachment", "wb_task_submission", "wb_task_submission_attachment",
            "wb_knowledge_item", "wb_knowledge_version", "wb_notification_outbox",
            "wb_user_notification_pref", "wb_external_notification_delivery",
            "wb_knowledge_version_repository", "wb_knowledge_proposal", "wb_knowledge_proposal_event", "wb_workspace_operation_request",
            "wb_knowledge_read_receipt", "wb_knowledge_usage", "wb_knowledge_feedback", "wb_knowledge_review_event",
            "wb_team_asset_item", "wb_team_asset_version", "wb_team_asset_version_repository", "wb_team_asset_proposal", "wb_team_asset_proposal_event"
    );

    /** 新语义关键列抽查清单：表 -> 必须存在的列 */
    private static final Map<String, List<String>> REQUIRED_COLUMNS = Map.ofEntries(
            Map.entry("wb_user", List.of("user_id", "user_no", "user_name", "org_id", "org_name", "updated_at")),
            Map.entry("wb_user_org", List.of("user_id", "position_type", "org_id", "org_no", "status", "updated_at")),
            Map.entry("wb_org", List.of("org_id", "org_no", "org_name", "parent_org_id", "path_id", "path_name", "updated_at")),
            Map.entry("wb_workspace", List.of("workspace_id", "creator_user_id", "access_version")),
            Map.entry("wb_workspace_member", List.of("role","status","version","updated_at","left_at")),
            Map.entry("wb_workspace_request", List.of("workspace_id","actor_id","request_id","fingerprint","response")),
            Map.entry("wb_repository", List.of("repository_id", "remote_url", "remote_url_sha256", "status", "owner_user_id", "version")),
            Map.entry("wb_project", List.of("project_id", "owner_user_id", "version")),
            Map.entry("wb_conversation", List.of("conversation_id", "project_id", "owner_user_id", "status", "brief_source", "brief_updated_at", "synced_sequence", "share_mode", "share_status", "stopped_at")),
            Map.entry("wb_conversation_repository", List.of("conversation_id", "repository_id")),
            Map.entry("wb_snapshot", List.of("snapshot_id", "project_id", "source_conversation_id",
                    "source_owner_user_id", "source_title", "source_synced_sequence", "source_synced_at",
                    "from_sequence", "to_sequence", "message_count", "text", "sha256", "storage_uri",
                    "created_by_user_id", "created_at")),
            Map.entry("wb_task", List.of("task_id", "project_id", "assignee_id", "status", "version", "conversation_id")),
            Map.entry("wb_task_transition", List.of("task_id", "version", "actor_id", "from_status", "to_status", "commit_sha", "from_assignee_id", "to_assignee_id", "previous_conversation_id", "submission_id")),
            Map.entry("wb_project_attachment", List.of("attachment_id", "project_id", "uploader_id", "source_conversation_id",
                    "display_name", "content_type", "size_bytes", "sha256", "object_key", "status", "request_id", "fingerprint",
                    "created_at", "ready_at", "expires_at", "reclaimed_at")),
            Map.entry("wb_task_submission", List.of("submission_id", "task_id", "project_id", "submission_number",
                    "task_version", "submitted_by", "created_at", "delivery_json", "content_sha256")),
            Map.entry("wb_task_submission_attachment", List.of("task_id", "submission_id", "attachment_id")),
            Map.entry("wb_task_link", List.of("task_id", "link_type", "version_id", "knowledge_id")),
            Map.entry("wb_task_request", List.of("project_id", "actor_id", "request_id", "fingerprint", "response")),
            Map.entry("wb_knowledge_item", List.of("workspace_id", "knowledge_id", "term_key", "current_version_id",
                    "version", "indexed_version", "archived", "last_reviewed_at", "reviewed_feedback_id")),
            Map.entry("wb_knowledge_version", List.of("knowledge_id", "version_id", "version", "text", "level", "scope_kind", "content_type", "contributors", "proposal_id", "reviewer_id", "reviewed_at")),
            Map.entry("wb_knowledge_version_repository",List.of("version_id","repository_id")),
            Map.entry("wb_knowledge_proposal",List.of("proposal_id","workspace_id","proposer_id","proposer_member_version","content","revision","status","submitted_at")),
            Map.entry("wb_knowledge_proposal_event",List.of("proposal_id","content","actor_id","kind")),
            Map.entry("wb_team_asset_item",List.of("workspace_id","asset_id","asset_key","current_version_id","revision","state")),
            Map.entry("wb_team_asset_version",List.of("asset_id","version_id","content","scan_report","content_digest")),
            Map.entry("wb_team_asset_version_repository",List.of("version_id","repository_id")),
            Map.entry("wb_team_asset_proposal",List.of("workspace_id","proposal_id","proposer_id","proposer_member_version","content","scan_report","revision","status")),
            Map.entry("wb_team_asset_proposal_event",List.of("proposal_id","content","scan_report","actor_id","kind")),
            Map.entry("wb_workspace_operation_request",List.of("workspace_id","actor_id","request_id","fingerprint","response")),
            Map.entry("wb_knowledge_read_receipt",List.of("read_id","knowledge_id","version_id")),
            Map.entry("wb_knowledge_usage",List.of("knowledge_id","version_id","read_count")),
            Map.entry("wb_knowledge_feedback",List.of("knowledge_id","version_id","user_id","value","event_id")),
            Map.entry("wb_knowledge_review_event",List.of("knowledge_id","version_id","actor_id","kind","note")),
            Map.entry("wb_notification_outbox", List.of("workspace_id", "user_id", "project_id", "event_id", "event_type", "object_id")),
            Map.entry("wb_user_notification_pref", List.of("user_id", "external_enabled", "subscribed_events",
                    "dnd_enabled", "dnd_start_minute", "dnd_end_minute", "dnd_timezone",
                    "merge_window_sec", "version", "created_at", "updated_at")),
            Map.entry("wb_external_notification_delivery", List.of("delivery_id", "user_id", "workspace_id", "project_id",
                    "event_type", "object_id", "actor_id", "urgency", "title_snapshot", "merge_key",
                    "status", "skip_reason", "attempt_count", "max_attempts", "available_at",
                    "last_error", "occurred_at", "created_at", "updated_at"))
    );

    /** 严禁存在的已废弃表集合（历史流水表 + 旧协作模型表，防架构倒退） */
    private static final List<String> REMOVED_TABLES = List.of(
            "wb_knowledge_request", "wb_device", "wb_local_repo_binding",
            "wb_message", "wb_execution", "wb_execution_event", "wb_execution_receipt",
            "wb_request_receipt", "wb_device_request", "wb_outbox_event",
            "wb_device_project", "wb_handoff", "wb_message_reference"
    );

    /** 严禁残留的旧语义列：表 -> 禁止列 */
    private static final Map<String, List<String>> REMOVED_COLUMNS = Map.ofEntries(
            Map.entry("wb_conversation", List.of("device_id", "created_by_user_id", "current_user_id", "active_execution_id", "next_sequence", "pk_id",
                    "created_at_ms", "updated_at_ms", "brief_updated_at_ms")),
            Map.entry("wb_user", List.of("pk_id", "created_at_ms", "username", "display_name")),
            Map.entry("wb_workspace", List.of("pk_id", "created_at_ms")),
            Map.entry("wb_workspace_member", List.of("pk_id", "created_at_ms")),
            Map.entry("wb_repository", List.of("pk_id", "created_at_ms", "updated_at_ms")),
            Map.entry("wb_project", List.of("pk_id", "created_at_ms", "updated_at_ms")),
            Map.entry("wb_project_member", List.of("pk_id", "created_at_ms", "updated_at_ms")),
            Map.entry("wb_project_repository", List.of("pk_id", "created_at_ms")),
            Map.entry("wb_conversation_repository", List.of("pk_id", "created_at_ms"))
    );

    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final IdentityRepository identity;

    public Foundation(DataSource source, JdbcTransactionManager transactions, IdentityRepository identity) {
        this.jdbc = new JdbcTemplate(source);
        this.jdbc.setQueryTimeout(2);
        this.transaction = new TransactionTemplate(transactions);
        this.identity = identity;
    }

    // 测试接缝：直接注入 JdbcTemplate，便于用内存替身核对校验清单，生产装配仍走上面的构造器
    Foundation(JdbcTemplate jdbc, TransactionTemplate transaction, IdentityRepository identity) {
        this.jdbc = jdbc;
        this.transaction = transaction;
        this.identity = identity;
    }

    /**
     * 启动期只读核对数据库结构是否完全满足规范。
     * 收集全部缺失表、缺失列、违规残留后一次性打印清单并抛出 IllegalStateException 阻止启动；
     * 绝不执行任何 DDL。
     */
    public void validate() {
        List<String> problems = new ArrayList<>();

        // 逐表核对存在性、引擎、字符集与自增主键
        for (String table : REQUIRED_TABLES) {
            Integer ok = jdbc.queryForObject(
                    "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?"
                            + " AND engine = 'InnoDB' AND table_collation LIKE 'utf8mb4%'",
                    Integer.class, table
            );
            if (!Integer.valueOf(1).equals(ok)) {
                problems.add("缺失合规表: " + table);
                continue;
            }
            Integer key = jdbc.queryForObject(
                    "SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?"
                            + " AND column_name = 'id' AND column_type = 'bigint unsigned' AND column_key = 'PRI' AND extra LIKE '%auto_increment%'",
                    Integer.class, table
            );
            if (!Integer.valueOf(1).equals(key)) {
                problems.add("表缺少自增物理主键 id: " + table);
            }
            for (String column : REQUIRED_COLUMNS.getOrDefault(table, List.of())) {
                Integer columnOk = jdbc.queryForObject(
                        "SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?",
                        Integer.class, table, column
                );
                if (!Integer.valueOf(1).equals(columnOk)) {
                    problems.add("表缺少必需列: " + table + "." + column);
                }
            }
        }

        // 防御旧表与旧列残留
        for (String table : REMOVED_TABLES) {
            Integer stale = jdbc.queryForObject(
                    "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?",
                    Integer.class, table
            );
            if (Integer.valueOf(1).equals(stale)) {
                problems.add("存在已废弃表: " + table);
            }
        }
        REMOVED_COLUMNS.forEach((table, columns) -> columns.forEach(column -> {
            Integer stale = jdbc.queryForObject(
                    "SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?",
                    Integer.class, table, column
            );
            if (Integer.valueOf(1).equals(stale)) {
                problems.add("存在已废弃列: " + table + "." + column);
            }
        }));

        if (!problems.isEmpty()) {
            StringBuilder report = new StringBuilder("数据库结构不符合协作模型规范（应用从不执行 DDL，请按 db/schema.sql 手工建库）：\n");
            problems.forEach(problem -> report.append("  - ").append(problem).append('\n'));
            System.err.print(report);
            throw new IllegalStateException("数据库结构校验失败，共 " + problems.size() + " 项问题");
        }
    }

    /** 只读校验当前元数据和版本指针；应用启动不补字段、不猜测旧分类。 */
    public void validateKnowledgeMetadata() {
        Long invalid=jdbc.queryForObject("SELECT COUNT(*) FROM wb_knowledge_version WHERE level NOT IN ('rule','experience','term') OR scope_kind NOT IN ('workspace','repositories') OR content_type<>'article' OR JSON_VALID(contributors)=0",Long.class);
        Long pointers=jdbc.queryForObject("SELECT COUNT(*) FROM wb_knowledge_item i LEFT JOIN wb_knowledge_version v ON v.knowledge_id=i.knowledge_id AND v.version_id=i.current_version_id WHERE v.version_id IS NULL",Long.class);
        if(invalid!=0||pointers!=0)throw new IllegalStateException("知识元数据尚未初始化或版本指针无效；先由运维核验结构并显式运行 init-knowledge。");
    }

    /** 运维先显式补齐 canonical DDL 后运行；仅处理全空的已核验元数据，绝不执行 DDL 或覆盖已有发布信息。 */
    public void initializeKnowledge() {
        transaction.executeWithoutResult(status->{
            for(String ws:jdbc.query("SELECT workspace_id FROM wb_workspace ORDER BY workspace_id",(r,i)->r.getString(1)))identity.lockWorkspace(ws);
            var rows=jdbc.queryForList("SELECT knowledge_id,version_id,author_id,level,scope_kind,content_type,contributors,proposal_id,reviewer_id,reviewed_at FROM wb_knowledge_version");
            for(var row:rows){
                boolean blank="".equals(row.get("level"))&&"".equals(row.get("scope_kind"))&&"".equals(row.get("content_type"));
                if(!blank)continue;
                if(!"".equals(row.get("proposal_id"))||!"".equals(row.get("reviewer_id"))||row.get("reviewed_at")!=null||!Set.of("","[]").contains(row.get("contributors"))||!String.valueOf(row.get("author_id")).matches("[0-9a-f]{32}"))throw new IllegalStateException("历史知识存在混合元数据，请人工核对："+row.get("version_id"));
                String version=String.valueOf(row.get("version_id"));
                if(jdbc.queryForObject("SELECT COUNT(*) FROM wb_knowledge_version_repository WHERE version_id=?",Long.class,version)!=0)throw new IllegalStateException("未初始化版本已有指定范围，拒绝覆盖。");
                jdbc.update("UPDATE wb_knowledge_version SET level='experience',scope_kind='workspace',content_type='article',contributors=JSON_ARRAY(author_id) WHERE version_id=? AND level='' AND scope_kind='' AND content_type=''",version);
            }
            validateKnowledgeMetadata();
        });
    }

    /** 运维显式映射初始化历史团队；不覆盖已生效角色。 */
    public void initializeRoles(String mappingFile) {
        var mapper=tools.jackson.databind.json.JsonMapper.builder().build();
        tools.jackson.databind.JsonNode mappings;
        try { mappings=mapper.readTree(java.nio.file.Files.readString(java.nio.file.Path.of(mappingFile))); }
        catch(java.io.IOException e) { throw new IllegalArgumentException("无法读取团队角色映射文件",e); }
        if(!mappings.isArray() || mappings.size()>1000)throw new IllegalArgumentException("映射必须为有界数组");
        var inputs=new java.util.TreeMap<String,tools.jackson.databind.JsonNode>();
        for(var m:mappings) {
            if(!m.isObject() || !m.has("workspaceId") || !m.has("adminUserId"))throw new IllegalArgumentException("映射缺少团队/管理员");
            for(var key:m.propertyNames()) if(!java.util.Set.of("workspaceId","adminUserId","creatorUserId").contains(key))throw new IllegalArgumentException("未知映射字段");
            if(inputs.put(m.path("workspaceId").asText(),m)!=null)throw new IllegalArgumentException("团队映射重复");
        }
        transaction.executeWithoutResult(status -> {
            var pending=jdbc.queryForList("SELECT DISTINCT workspace_id FROM wb_workspace_member WHERE role=0 ORDER BY workspace_id",String.class);
            if(!inputs.keySet().containsAll(pending))throw new IllegalArgumentException("缺少团队管理员映射："+pending);
            for(var entry:inputs.entrySet()) {
                String workspace=entry.getKey(),admin=entry.getValue().path("adminUserId").asText();
                if(identity.findWorkspaceById(workspace).isEmpty())throw new IllegalArgumentException("映射团队不存在："+workspace);
                identity.lockWorkspace(workspace);
                var rows=jdbc.queryForObject("SELECT COUNT(*) FROM wb_workspace_member WHERE workspace_id=? AND role=0",Integer.class,workspace);
                if(rows==0)continue;
                int existing=jdbc.queryForObject("SELECT COUNT(*) FROM wb_workspace_member WHERE workspace_id=? AND role<>0",Integer.class,workspace);
                if(existing>0)throw new IllegalArgumentException("团队部分成员已有角色，禁止覆盖现有权限："+workspace);
                int valid=jdbc.queryForObject("SELECT COUNT(*) FROM wb_workspace_member m JOIN wb_user u ON u.user_id=m.user_id WHERE m.workspace_id=? AND m.user_id=? AND m.status=1 AND u.enabled=1",Integer.class,workspace,admin);
                if(valid!=1)throw new IllegalArgumentException("管理员必须是团队现有启用成员："+workspace);
                String creator=entry.getValue().path("creatorUserId").asText("");
                if(!creator.isEmpty() && identity.findUserById(creator).isEmpty())throw new IllegalArgumentException("创建者用户不存在："+workspace);
                jdbc.update("UPDATE wb_workspace_member SET role=2 WHERE workspace_id=? AND role=0",workspace);
                jdbc.update("UPDATE wb_workspace_member SET role=1 WHERE workspace_id=? AND user_id=?",workspace,admin);
                if(!creator.isEmpty())jdbc.update("UPDATE wb_workspace SET creator_user_id=? WHERE workspace_id=? AND creator_user_id=''",creator,workspace);
                jdbc.update("UPDATE wb_workspace SET access_version=access_version+1 WHERE workspace_id=?",workspace);
            }
            validateRoles();
        });
    }

    /** 不猜测历史创建者或自动提权；数据初始化未完成时给出明确团队标识。 */
    public void validateRoles() {
        var invalid=jdbc.queryForList("""
            SELECT w.workspace_id FROM wb_workspace w WHERE
            NOT EXISTS(SELECT 1 FROM wb_workspace_member m JOIN wb_user u ON u.user_id=m.user_id
              WHERE m.workspace_id=w.workspace_id AND m.status=1 AND m.role=1 AND u.enabled=1)
            OR EXISTS(SELECT 1 FROM wb_workspace_member m WHERE m.workspace_id=w.workspace_id AND
              (m.role NOT IN(1,2) OR m.status NOT IN(1,2) OR m.version<1))
            """,String.class);
        if(!invalid.isEmpty())throw new IllegalStateException("团队角色尚未正确初始化，请按显式映射维护："+invalid);
    }

    /**
     * 初始化演示环境的基础数据（用户与工作区）。
     * 具备幂等并发重试防护，支持在并发启动时安全避让主键冲突。
     */
    public void initializeDemo() {
        for (int attempt = 0; ; attempt++) {
            try {
                transaction.executeWithoutResult(status -> insertMissing());
                return;
            } catch (DuplicateKeyException conflict) {
                if (attempt == 1) {
                    throw conflict;
                }
            }
        }
    }

    private void insertMissing() {
        long now = System.currentTimeMillis();
        List<Org> orgNodes = List.of(
                new Org("org-001", "100001", "信息技术部", "", "", "", "org-001", "100001", "信息技术部", false, now, now),
                new Org("org-002", "100002", "架构管理团队", "org-001", "100001", "信息技术部", "org-001/org-002", "100001/100002", "信息技术部/架构管理团队", false, now, now),
                new Org("org-003", "100003", "零售应用架构四室", "org-002", "100002", "架构管理团队", "org-001/org-002/org-003", "100001/100002/100003", "信息技术部/架构管理团队/零售应用架构四室", false, now, now),
                new Org("org-004", "100004", "平台架构二组", "org-003", "100003", "零售应用架构四室", "org-001/org-002/org-003/org-004", "100001/100002/100003/100004", "信息技术部/架构管理团队/零售应用架构四室/平台架构二组", true, now, now)
        );
        for (Org org : orgNodes) {
            if (identity.findOrgById(org.orgId()).isEmpty()) {
                identity.insertOrg(org);
            }
        }

        List<String[]> demoUsers = List.of(
                new String[]{"80278667", "沈北辰"},
                new String[]{"80278668", "张景新"},
                new String[]{"80278669", "王大林"},
                new String[]{"80278670", "冯学茗"},
                new String[]{"80278671", "杨康"}
        );
        List<String> userIds = new ArrayList<>();
        for (String[] entry : demoUsers) {
            String userNo = entry[0];
            String userName = entry[1];
            var found = identity.findUserByUserNo(userNo);
            String userId;
            if (found.isEmpty()) {
                userId = UUID.randomUUID().toString().replace("-", "");
                identity.insertUser(new User(
                        userId,
                        userNo,
                        userName,
                        "",
                        "org-004",
                        "100004",
                        "平台架构二组",
                        "org-001/org-002/org-003/org-004",
                        "100001/100002/100003/100004",
                        "信息技术部/架构管理团队/零售应用架构四室/平台架构二组",
                        true,
                        now,
                        now
                ));
            } else {
                userId = found.get().id();
            }
            userIds.add(userId);
            if (!identity.userOrgExists(userId, "org-004")) {
                identity.insertUserOrg(new UserOrg(
                        userId,
                        1,
                        "org-004",
                        "100004",
                        "平台架构二组",
                        "org-001/org-002/org-003/org-004",
                        "100001/100002/100003/100004",
                        "信息技术部/架构管理团队/零售应用架构四室/平台架构二组",
                        1,
                        now,
                        now
                ));
            }
        }

        var workspace = identity.findWorkspaceBySlug("demo");
        String workspaceId = workspace.map(Workspace::id).orElseGet(() -> {
            String id = UUID.randomUUID().toString();
            identity.insertWorkspace(new Workspace(id, "demo", "平台架构二组协作区", userIds.getFirst(), 1, now));
            return id;
        });
        for (String userId : userIds) {
            if (identity.findMember(workspaceId, userId).isEmpty()) {
                identity.insertMember(new WorkspaceMember(workspaceId, userId, userId.equals(userIds.getFirst())
                        ? workbench.collaboration.domain.identity.WorkspaceRole.ADMIN : workbench.collaboration.domain.identity.WorkspaceRole.DEVELOPER, true, 1, now, now, now));
            }
        }
    }

    /**
     * 数据库实时心跳探测，供健康检查端点快速测试数据库连通性。
     */
    public void ping() {
        jdbc.queryForObject("SELECT 1", Integer.class);
    }
}
