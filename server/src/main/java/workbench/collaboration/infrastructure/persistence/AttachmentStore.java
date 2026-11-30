package workbench.collaboration.infrastructure.persistence;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;
import workbench.collaboration.domain.attachment.Attachment;
import workbench.collaboration.interfaces.dto.AttachmentDtos.AttachmentUsage;
import javax.sql.DataSource;
import java.time.LocalDateTime;
import java.util.List;
import java.util.Optional;

/**
 * 附件预约、配额和历史引用的唯一元数据仓储；由应用层短事务控制。
 * 写入先持Workspace资格锁，再锁Project行、附件行；字节传输不进入本仓储。
 */
@Repository
public class AttachmentStore {
    private final JdbcTemplate jdbc;
    private static final RowMapper<Attachment> ROW = (r, i) -> new Attachment(
            r.getString("attachment_id"), r.getString("project_id"), r.getString("uploader_id"),
            empty(r.getString("source_conversation_id")), r.getString("display_name"), r.getString("content_type"),
            r.getLong("size_bytes"), r.getString("sha256"), r.getString("object_key"), r.getInt("status"),
            r.getString("request_id"), r.getString("fingerprint"), time(r, "created_at"), time(r, "ready_at"),
            time(r, "expires_at"), time(r, "reclaimed_at"));

    public AttachmentStore(DataSource source) { jdbc = new JdbcTemplate(source); }

    /** Project行统一串行配额和引用/删除变更；调用前已按Workspace锁顺序鉴权。 */
    public void lockProject(String project) {
        jdbc.queryForList("SELECT project_id FROM wb_project WHERE project_id=? FOR UPDATE", project);
    }

    public Optional<Attachment> find(String project, String id, boolean lock) {
        return jdbc.query("SELECT * FROM wb_project_attachment WHERE project_id=? AND attachment_id=?"
                + (lock ? " FOR UPDATE" : ""), ROW, project, id).stream().findFirst();
    }

    public Optional<Attachment> request(String project, String uploader, String request) {
        return jdbc.query("SELECT * FROM wb_project_attachment WHERE project_id=? AND uploader_id=? AND request_id=?",
                ROW, project, uploader, request).stream().findFirst();
    }

    public void insert(Attachment a) {
        jdbc.update("""
                INSERT INTO wb_project_attachment
                  (attachment_id,project_id,uploader_id,source_conversation_id,display_name,content_type,size_bytes,
                   sha256,object_key,status,request_id,fingerprint,created_at,ready_at,expires_at,reclaimed_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                """, a.id(), a.projectId(), a.uploaderId(), a.sourceConversationId() == null ? "" : a.sourceConversationId(),
                a.name(), a.contentType(), a.sizeBytes(), a.sha256(), a.objectKey(), a.status(), a.requestId(), a.fingerprint(),
                Times.ofMs(a.createdAtMs()), Times.ofMs(0), Times.ofMs(a.expiresAtMs()), Times.ofMs(0));
    }

    public void ready(String project, String id, long now) {
        jdbc.update("UPDATE wb_project_attachment SET status=2,ready_at=?,expires_at=? WHERE project_id=? AND attachment_id=? AND status=1",
                Times.ofMs(now), Times.ofMs(0), project, id);
    }

    public void remove(String project, String id) {
        jdbc.update("UPDATE wb_project_attachment SET status=3 WHERE project_id=? AND attachment_id=?", project, id);
    }

    public void reclaimed(String project, String id, long now) {
        jdbc.update("UPDATE wb_project_attachment SET reclaimed_at=? WHERE project_id=? AND attachment_id=? AND status=3",
                Times.ofMs(now), project, id);
    }

    public boolean referenced(String id) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM wb_task_submission_attachment WHERE attachment_id=?", Long.class, id) > 0;
    }

    /** ready和已移除待回收对象算已用，未确认且未回收的预约算预占；过期预约不提前释放。 */
    public AttachmentUsage usage(String project) {
        return jdbc.queryForObject("""
                SELECT COALESCE(SUM(CASE WHEN ready_at<>? THEN size_bytes ELSE 0 END),0),
                       COALESCE(SUM(CASE WHEN ready_at=? THEN size_bytes ELSE 0 END),0)
                FROM wb_project_attachment WHERE project_id=? AND reclaimed_at=?
                """, (r, i) -> new AttachmentUsage(r.getLong(1), r.getLong(2), Attachment.PROJECT_QUOTA),
                Times.ofMs(0), Times.ofMs(0), project, Times.ofMs(0));
    }

    public List<Attachment> list(String project, String source, String after, int limit) {
        return jdbc.query("""
                SELECT * FROM wb_project_attachment WHERE project_id=? AND status=2 AND attachment_id>?
                  AND (? IS NULL OR source_conversation_id=?) ORDER BY attachment_id LIMIT ?
                """, ROW, project, after, source, source, limit);
    }

    /** 有界后台扫描；失败的removed对象下一轮继续回收，ready永不过期。 */
    public List<Attachment> cleanupCandidates(long now) {
        return jdbc.query("""
                SELECT * FROM wb_project_attachment WHERE (status=1 AND expires_at<=?)
                  OR (status=3 AND reclaimed_at=?) ORDER BY id LIMIT 100
                """, ROW, Times.ofMs(now), Times.ofMs(0));
    }

    public String workspace(String project) {
        return jdbc.queryForObject("SELECT workspace_id FROM wb_project WHERE project_id=?", String.class, project);
    }

    private static long time(java.sql.ResultSet row, String col) throws java.sql.SQLException {
        return Times.ms(row.getObject(col, LocalDateTime.class));
    }
    private static String empty(String s) { return s.isEmpty() ? null : s; }
}
