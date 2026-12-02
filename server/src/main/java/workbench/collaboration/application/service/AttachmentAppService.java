package workbench.collaboration.application.service;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;
import workbench.collaboration.application.port.AttachmentObjectStore;
import workbench.collaboration.application.port.NotificationPort;
import workbench.collaboration.domain.access.ProjectAccessPolicy;
import workbench.collaboration.domain.attachment.Attachment;
import workbench.collaboration.domain.attachment.AttachmentFormat;
import workbench.collaboration.domain.conversation.ConversationRepository;
import workbench.collaboration.domain.conversation.ConversationShareStatus;
import workbench.collaboration.domain.identity.IdentityRepository;
import workbench.collaboration.domain.project.Project;
import workbench.collaboration.infrastructure.contract.Contracts;
import workbench.collaboration.infrastructure.persistence.AttachmentStore;
import workbench.collaboration.interfaces.ApiProblem;
import java.io.InputStream;
import java.util.Map;
import java.util.UUID;
import static workbench.collaboration.interfaces.dto.AttachmentDtos.*;

/**
 * 项目共享附件入口。预约 → 无数据库锁的有界传输 → 再鉴权确认 → 成员主动读取。
 * 对象先完整持久化、数据库后确认；失败对象可重试或到期回收，ready从不指向半个文件。
 * 单实例对象互斥在短事务之外，所有写事务固定按Workspace→Project→附件顺序取锁。
 */
@Service
public class AttachmentAppService {
    private static final Logger LOG = LoggerFactory.getLogger(AttachmentAppService.class);
    private final ProjectAccessPolicy policy;
    private final IdentityRepository identity;
    private final ConversationRepository conversations;
    private final AttachmentStore attachments;
    private final AttachmentObjectStore objects;
    private final NotificationPort notifications;
    private final Contracts contracts;
    private final TransactionTemplate transaction;

    public AttachmentAppService(ProjectAccessPolicy policy, IdentityRepository identity,
                                ConversationRepository conversations, AttachmentStore attachments,
                                AttachmentObjectStore objects, NotificationPort notifications,
                                Contracts contracts, JdbcTransactionManager transactions) {
        this.policy = policy; this.identity = identity; this.conversations = conversations;
        this.attachments = attachments; this.objects = objects; this.notifications = notifications;
        this.contracts = contracts; this.transaction = new TransactionTemplate(transactions);
    }

    /** 相同请求内容重放返回同一预约；过期/已删除预约不能隐式分配新ID。 */
    public String create(String actor, String workspace, String project, String body) {
        var request = contracts.decode("AttachmentCreateRequest", body, AttachmentCreateRequest.class);
        AttachmentFormat.requireMetadata(request.name(), request.contentType());
        String fingerprint = IdempotentCalls.fingerprint("attachment.create", contracts.encode("AttachmentCreateRequest", request));
        return transaction.execute(tx -> {
            authorize(actor, workspace, project, true);
            var existing = attachments.request(project, actor, request.requestId());
            if (existing.isPresent()) {
                var a = existing.get();
                if (!a.fingerprint().equals(fingerprint)) throw new ApiProblem(409, "REQUEST_ID_CONFLICT");
                requireLive(a);
                return encode(a);
            }
            if (request.sourceConversationId() != null) {
                conversations.findById(request.sourceConversationId()).filter(c -> workspace.equals(c.workspaceId())
                        && project.equals(c.projectId()) && actor.equals(c.ownerUserId())
                        && ConversationShareStatus.ACTIVE.code.equals(c.shareStatus()))
                        .orElseThrow(() -> new ApiProblem(404, "RESOURCE_NOT_FOUND"));
            }
            var usage = attachments.usage(project);
            if (usage.usedBytes() + usage.reservedBytes() + request.sizeBytes() > Attachment.PROJECT_QUOTA) {
                throw new ApiProblem(409, "ATTACHMENT_QUOTA_EXCEEDED");
            }
            long now = System.currentTimeMillis();
            String id = UUID.randomUUID().toString();
            var a = new Attachment(id, project, actor, request.sourceConversationId(), request.name(), request.contentType(),
                    request.sizeBytes(), request.sha256(), project + "/" + id, Attachment.UPLOADING,
                    request.requestId(), fingerprint, now, 0, now + Attachment.RESERVATION_MS, 0);
            attachments.insert(a);
            return encode(a);
        });
    }

    /** 列表只展示已确认文件；容量仍含他人的预约，但不泄露预约文件元数据。 */
    public String list(String actor, String workspace, String project, String after, int limit, String source) {
        if (limit < 1 || limit > 100) throw new ApiProblem(400, "INVALID_REQUEST");
        return transaction.execute(tx -> {
            authorize(actor, workspace, project, false);
            var rows = attachments.list(project, source, after, limit + 1);
            var page = rows.subList(0, Math.min(rows.size(), limit));
            return contracts.encode("AttachmentListResponse", new AttachmentListResponse(
                    page.stream().map(AttachmentAppService::summary).toList(),
                    rows.size() > limit ? page.getLast().id() : null, attachments.usage(project)));
        });
    }

    public String read(String actor, String workspace, String project, String id) {
        return transaction.execute(tx -> {
            authorize(actor, workspace, project, false);
            var a = find(project, id, false);
            requireLive(a);
            if (a.status() != Attachment.READY && !a.uploaderId().equals(actor)) throw missing();
            return encode(a);
        });
    }

    /** 传输不持数据库锁；结束后重新验证当前账号/成员/归档/有效期才能共享。 */
    public String upload(String actor, String workspace, String project, String id, InputStream input) {
        return objects.exclusive(project + "/" + id, () -> {
            var before = transaction.execute(tx -> {
                authorize(actor, workspace, project, true);
                var a = find(project, id, true);
                requireLive(a);
                if (!a.uploaderId().equals(actor)) throw missing();
                return a;
            });
            objects.put(before, input);
            return transaction.execute(tx -> {
                authorize(actor, workspace, project, true);
                var current = find(project, id, true);
                requireLive(current);
                if (!current.uploaderId().equals(actor)) throw missing();
                if (current.status() == Attachment.UPLOADING) {
                    attachments.ready(project, id, System.currentTimeMillis());
                    publish(actor, workspace, project, id);
                }
                return encode(find(project, id, false));
            });
        });
    }

    /** 完整校验对象，再次鉴权后才向控制器返回字节，读取和移除不能同时进行。 */
    public Download download(String actor, String workspace, String project, String id) {
        return objects.exclusive(project + "/" + id, () -> {
            var a = transaction.execute(tx -> {
                authorize(actor, workspace, project, false);
                var found = find(project, id, false);
                requireReady(found);
                return found;
            });
            byte[] bytes = objects.read(a);
            transaction.executeWithoutResult(tx -> {
                authorize(actor, workspace, project, false);
                requireReady(find(project, id, false));
            });
            return new Download(a.name(), bytes);
        });
    }

    /** 仅上传人/项目负责人可显式移除无历史引用的文件；回收失败仍保留容量占用并允许重试。 */
    public void delete(String actor, String workspace, String project, String id) {
        objects.exclusive(project + "/" + id, () -> {
            var a = transaction.execute(tx -> {
                var target = authorize(actor, workspace, project, true);
                var found = find(project, id, true);
                if (!found.uploaderId().equals(actor) && !target.ownerUserId().equals(actor)) throw missing();
                if (attachments.referenced(id)) throw new ApiProblem(409, "ATTACHMENT_REFERENCED");
                if (found.status() != Attachment.REMOVED) {
                    attachments.remove(project, id);
                    publish(actor, workspace, project, id);
                }
                return found;
            });
            reclaim(workspace, a);
            return null;
        });
    }

    /** 只回收过期上传和已删除对象，所有ready/历史交付长期保留。每轮最多100个，不因单个故障停全批。 */
    @Scheduled(fixedDelay = 60_000, initialDelay = 60_000)
    public void cleanup() {
        for (var candidate : attachments.cleanupCandidates(System.currentTimeMillis())) {
            try {
                objects.exclusive(candidate.objectKey(), () -> {
                    String workspace = attachments.workspace(candidate.projectId());
                    var removed = transaction.execute(tx -> {
                        identity.lockWorkspace(workspace);
                        attachments.lockProject(candidate.projectId());
                        var current = find(candidate.projectId(), candidate.id(), true);
                        if (current.status() == Attachment.READY || current.reclaimedAtMs() != 0) return null;
                        if (current.status() == Attachment.UPLOADING && current.expiresAtMs() > System.currentTimeMillis()) return null;
                        attachments.remove(current.projectId(), current.id());
                        return current;
                    });
                    if (removed != null) reclaim(workspace, removed);
                    return null;
                });
            } catch (RuntimeException failed) { LOG.warn("附件回收未完成，将在下轮重试；attachmentId={}", candidate.id()); }
        }
    }

    private void reclaim(String workspace, Attachment a) {
        if (a.reclaimedAtMs() != 0) return;
        objects.delete(a.objectKey());
        transaction.executeWithoutResult(tx -> {
            identity.lockWorkspace(workspace);
            attachments.lockProject(a.projectId());
            attachments.reclaimed(a.projectId(), a.id(), System.currentTimeMillis());
        });
    }

    private Project authorize(String actor, String workspace, String project, boolean writing) {
        policy.requireWorkspaceMember(workspace, actor);
        if (writing) attachments.lockProject(project);
        var target = writing ? policy.requireActiveProject(workspace, project) : policy.requireProject(workspace, project);
        policy.requireActiveMember(project, actor);
        return target;
    }
    private Attachment find(String project, String id, boolean lock) {
        return attachments.find(project, id, lock).orElseThrow(AttachmentAppService::missing);
    }
    private static void requireLive(Attachment a) {
        if (a.status() == Attachment.REMOVED) throw missing();
        if (a.status() == Attachment.UPLOADING && a.expiresAtMs() <= System.currentTimeMillis()) {
            throw new ApiProblem(409, "ATTACHMENT_UPLOAD_EXPIRED");
        }
    }
    private static void requireReady(Attachment a) {
        requireLive(a);
        if (a.status() != Attachment.READY) throw new ApiProblem(409, "ATTACHMENT_NOT_READY");
    }
    private String encode(Attachment a) {
        return contracts.encode("AttachmentDetail", new AttachmentDetail(a.id(), a.projectId(), a.sourceConversationId(),
                a.name(), a.contentType(), a.sizeBytes(), a.sha256(), a.uploaderId(), a.createdAtMs(),
                a.status() == Attachment.READY ? a.readyAtMs() : null,
                a.status() == Attachment.READY ? "ready" : "uploading",
                a.status() == Attachment.READY ? null : a.expiresAtMs()));
    }
    public static AttachmentSummary summary(Attachment a) {
        return new AttachmentSummary(a.id(), a.projectId(), a.sourceConversationId(), a.name(), a.contentType(),
                a.sizeBytes(), a.sha256(), a.uploaderId(), a.createdAtMs(), a.readyAtMs());
    }
    private void publish(String actor, String workspace, String project, String id) {
        notifications.publish("attachment.changed", id, Map.of("workspaceId", workspace, "actorId", actor, "projectId", project));
    }
    private static ApiProblem missing() { return new ApiProblem(404, "RESOURCE_NOT_FOUND"); }
    /** 控制器只拿展示名和完整字节，不能访问内部存储键。 */
    public record Download(String name, byte[] bytes) {}
}
