package workbench.collaboration.application.service;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import workbench.collaboration.application.port.AttachmentObjectStore;
import workbench.collaboration.application.port.ExternalNotificationRepository;
import workbench.collaboration.application.port.NotificationPort;
import workbench.collaboration.domain.access.ProjectAccessPolicy;
import workbench.collaboration.domain.conversation.ConversationRepository;
import workbench.collaboration.domain.identity.IdentityRepository;
import workbench.collaboration.domain.identity.User;
import workbench.collaboration.domain.project.ProjectStatus;
import workbench.collaboration.domain.project.ProjectRepository;
import workbench.collaboration.domain.attachment.Attachment;
import workbench.collaboration.domain.snapshot.SnapshotRepository;
import workbench.collaboration.domain.task.TaskStatus;
import workbench.collaboration.infrastructure.contract.Contracts;
import workbench.collaboration.infrastructure.persistence.KnowledgeStore;
import workbench.collaboration.infrastructure.persistence.TaskStore;
import workbench.collaboration.infrastructure.persistence.AttachmentStore;
import workbench.collaboration.interfaces.ApiProblem;

import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.Supplier;
import java.net.URI;
import java.nio.charset.StandardCharsets;

import static workbench.collaboration.interfaces.dto.TaskDtos.*;

/**
 * 项目任务的用户操作入口。成员授权 → 请求回执 → 版本及角色核对 → 落库与审计。
 * 关联仅记录已登记的本人会话。任何操作都不改变会话执行状态。
 */
@Service
public class TaskAppService {
    private final ProjectAccessPolicy policy;
    private final IdentityRepository identity;
    private final ConversationRepository conversations;
    private final SnapshotRepository snapshots;
    private final KnowledgeStore knowledge;
    private final TaskStore tasks;
    private final NotificationPort notifications;
    private final ExternalNotificationEnqueuer externalEnqueuer;
    private final Contracts contracts;
    private final AttachmentStore attachments;
    private final AttachmentObjectStore objects;
    private final ProjectRepository projects;
    private final TransactionTemplate transaction;

    public TaskAppService(ProjectAccessPolicy policy, IdentityRepository identity, ConversationRepository conversations,
                          SnapshotRepository snapshots, KnowledgeStore knowledge, TaskStore tasks,
                          NotificationPort notifications, ExternalNotificationEnqueuer externalEnqueuer,
                          Contracts contracts, AttachmentStore attachments, AttachmentObjectStore objects,
                          ProjectRepository projects, JdbcTransactionManager transactions) {
        this.policy = policy;
        this.identity = identity;
        this.conversations = conversations;
        this.snapshots = snapshots;
        this.knowledge = knowledge;
        this.tasks = tasks;
        this.notifications = notifications;
        this.externalEnqueuer = externalEnqueuer;
        this.contracts = contracts;
        this.attachments = attachments; this.objects = objects; this.projects = projects;
        this.transaction = new TransactionTemplate(transactions);
    }

    @Transactional
    public String create(String actor, String workspace, String project, String body) {
        authorize(actor, workspace, project, true);
        var request = contracts.decode("TaskCreateRequest", body, TaskCreateRequest.class);
        return write(project, actor, request.requestId(), IdempotentCalls.fingerprint("create", body), () -> {
            String assignee = request.assigneeId();
            policy.requireActiveMember(project, assignee);
            if (!identity.memberExists(workspace, assignee) || identity.findUserById(assignee).filter(User::enabled).isEmpty()) {
                throw new ApiProblem(404, "RESOURCE_NOT_FOUND");
            }
            var snapshotIds = request.snapshotIds() == null ? List.<String>of() : request.snapshotIds();
            var knowledgeRefs = request.knowledgeRefs() == null ? List.<KnowledgeRef>of() : request.knowledgeRefs();
            if (new HashSet<>(snapshotIds).size() != snapshotIds.size()
                    || new HashSet<>(knowledgeRefs).size() != knowledgeRefs.size()) {
                throw new ApiProblem(400, "INVALID_REQUEST");
            }
            snapshotIds.forEach(id -> snapshots.findInProject(project, id)
                    .orElseThrow(() -> new ApiProblem(404, "RESOURCE_NOT_FOUND")));
            knowledgeRefs.stream().sorted(Comparator.comparing(KnowledgeRef::knowledgeId))
                    .forEach(ref -> knowledge.requireReference(workspace, ref.knowledgeId(), ref.versionId()));

            String title = requireText(request.title());
            String description = requireText(request.description());
            long now = System.currentTimeMillis();
            String id = UUID.randomUUID().toString();
            var task = new TaskSummary(id, project, title, actor, assignee, TaskStatus.TODO.wire, 1, null, now, now);
            tasks.insert(task, description);
            snapshotIds.forEach(snapshotId -> tasks.addSnapshot(id, snapshotId));
            knowledgeRefs.forEach(ref -> tasks.addKnowledge(id, ref));
            tasks.append(id, new TaskTransition("created", actor, null, task.status(), 1, "", "", now, null, null));
            publish("task.assigned", actor, workspace, task);
            externalEnqueuer.enqueueTaskEvent(
                    workspace, project, id, "task.assigned", assignee, actor,
                    ExternalNotificationRepository.URGENCY_NORMAL, title, now);
            return encode(new TaskStore.StoredTask(task, description));
        });
    }

    @Transactional(readOnly = true)
    public String list(String actor, String workspace, String project, String assignee, String creator,
                       String status, String afterId, int limit) {
        authorize(actor, workspace, project, false);
        var rows = tasks.list(project, creator == null ? null : actor, assignee == null ? null : actor,
                status == null ? null : TaskStatus.parse(status).code, afterId, limit + 1);
        var page = rows.subList(0, Math.min(rows.size(), limit));
        return contracts.encode("TaskListResponse",
                new TaskListResponse(page, rows.size() > limit ? page.getLast().taskId() : null));
    }

    @Transactional(readOnly = true)
    public String read(String actor, String workspace, String project, String taskId) {
        authorize(actor, workspace, project, false);
        return encode(find(project, taskId));
    }

    @Transactional
    public String patch(String actor, String workspace, String project, String id, String body) {
        authorize(actor, workspace, project, true);
        var request = contracts.decode("TaskPatchRequest", body, TaskPatchRequest.class);
        return write(project, actor, request.requestId(), IdempotentCalls.fingerprint("patch", id, body), () -> {
            var task = requireVersion(project, id, request.expectedVersion());
            var summary = task.summary();
            TaskStatus.requireRole(canActForCreator(actor, workspace, project, summary.creatorId()));
            requireState(summary, TaskStatus.TODO);
            return save(actor, workspace, task, "edited", requireText(request.description()), TaskStatus.TODO,
                    summary.conversationId(), "", null);
        });
    }

    /**
     * 交付短事务预检 → 事务外核验不可变文件 → 再鉴权并原子提交版本/引用/流转/通知/回执。
     * 文件检查不跨Workspace/Project锁；最终事务重查ready与同一摘要，删除不能穿过引用提交。
     */
    public String transition(String actor, String workspace, String project, String id, String body) {
        var request = contracts.decode("TaskTransitionRequest", body, TaskTransitionRequest.class);
        String fingerprint = IdempotentCalls.fingerprint("transition", id, body);
        var preparation = transaction.execute(tx -> {
            authorize(actor, workspace, project, true);
            var replay = tasks.receipt(project, actor, request.requestId());
            if (replay.isPresent()) {
                if (!fingerprint.equals(replay.get().fingerprint())) throw new ApiProblem(409, "REQUEST_ID_CONFLICT");
                if (!replay.get().response().isEmpty()) return new SubmissionPrecheck(replay.get().response(), List.of());
            }
            var current = requireVersion(project, id, request.expectedVersion()).summary();
            TaskStatus.parse(current.status()).requireTransition(TaskStatus.parse(request.targetStatus()),
                    canActForCreator(actor, workspace, project, current.creatorId()), actor.equals(current.assigneeId()));
            var files = request.delivery() == null ? List.<Attachment>of() : request.delivery().attachmentIds().stream()
                    .sorted().map(fileId -> requireReadyAttachment(project, fileId, false)).toList();
            return new SubmissionPrecheck(null, files);
        });
        if (preparation.response() != null) return preparation.response();
        for (var file : preparation.files()) objects.exclusive(file.objectKey(), () -> { objects.read(file); return null; });
        return transaction.execute(tx -> {
            authorize(actor, workspace, project, true);
            return write(project, actor, request.requestId(), fingerprint, () -> {
            var task = requireVersion(project, id, request.expectedVersion());
            var summary = task.summary();
            var target = TaskStatus.parse(request.targetStatus());
            TaskStatus.parse(summary.status()).requireTransition(target, canActForCreator(actor, workspace, project, summary.creatorId()),
                    actor.equals(summary.assigneeId()));
            String submissionId = null;
            if (target == TaskStatus.REVIEW) {
                if (request.delivery() == null) throw new ApiProblem(409, "TASK_DELIVERY_REQUIRED");
                requireDelivery(workspace, project, request.delivery());
                var confirmedFiles = preparation.files().stream().map(checked -> {
                    var current = requireReadyAttachment(project, checked.id(), true);
                    if (!current.sha256().equals(checked.sha256()) || current.sizeBytes() != checked.sizeBytes()
                            || !current.objectKey().equals(checked.objectKey())) throw new ApiProblem(409, "ATTACHMENT_NOT_READY");
                    return AttachmentAppService.summary(current);
                }).toList();
                submissionId = UUID.randomUUID().toString();
                var submission = new TaskSubmission(submissionId, id, project, tasks.nextSubmissionNumber(project, id),
                        summary.version() + 1, actor, System.currentTimeMillis(), request.delivery(), confirmedFiles);
                String encoded = contracts.encode("TaskSubmission", submission);
                if (encoded.getBytes(StandardCharsets.UTF_8).length > 32 * 1024) throw new ApiProblem(413, "PAYLOAD_TOO_LARGE");
                tasks.insertSubmission(submission, encoded);
            } else if (TaskStatus.REVIEW.wire.equals(summary.status())) {
                var latest = tasks.latestSubmission(project, id);
                if (target == TaskStatus.DONE && latest.isEmpty()) throw new ApiProblem(409, "TASK_DELIVERY_REQUIRED");
                if (target == TaskStatus.DONE && latest.get().taskVersion() != summary.version()) throw new ApiProblem(409, "TASK_STATE_CONFLICT");
                submissionId = latest.map(TaskSubmission::submissionId).orElse(null);
            }
            String note = request.note() == null ? "" : request.note().strip();
            if (target == TaskStatus.TODO && note.isBlank()) throw new ApiProblem(400, "REVIEW_REASON_REQUIRED");
            return save(actor, workspace, task, "transition", task.description(), target, summary.conversationId(),
                    note, submissionId);
            });
        });
    }

    @Transactional
    public String link(String actor, String workspace, String project, String id, String body) {
        authorize(actor, workspace, project, true);
        var request = contracts.decode("TaskConversationRequest", body, TaskConversationRequest.class);
        return write(project, actor, request.requestId(), IdempotentCalls.fingerprint("link", id, body), () -> {
            var task = requireVersion(project, id, request.expectedVersion());
            var summary = task.summary();
            TaskStatus.requireRole(actor.equals(summary.assigneeId()));
            requireState(summary, TaskStatus.DOING);
            var source = conversations.findById(request.conversationId())
                    .filter(row -> workspace.equals(row.workspaceId()) && project.equals(row.projectId()))
                    .orElseThrow(() -> new ApiProblem(404, "RESOURCE_NOT_FOUND"));
            TaskStatus.requireRole(actor.equals(source.ownerUserId()));
            if (summary.conversationId() != null || !tasks.linkConversation(workspace, project, id, source.id(), actor)) {
                throw new ApiProblem(409, "TASK_CONVERSATION_CONFLICT");
            }
            return save(actor, workspace, task, "conversation_linked", task.description(), TaskStatus.DOING,
                    source.id(), "", null);
        });
    }

    /** 历次交付只读分页，任务和项目归属每次重查，不使用Inbox的显示窗口裁剪历史。 */
    @Transactional(readOnly = true)
    public String listSubmissions(String actor, String workspace, String project, String id, long afterNumber, int limit) {
        authorize(actor, workspace, project, false);
        find(project, id);
        if (afterNumber < 0 || afterNumber > 9_007_199_254_740_991L || limit < 1 || limit > 100) throw new ApiProblem(400, "INVALID_REQUEST");
        var rows = tasks.submissions(project, id, afterNumber, limit + 1);
        var page = rows.subList(0, Math.min(limit, rows.size()));
        return contracts.encode("TaskSubmissionListResponse", new TaskSubmissionListResponse(page,
                rows.size() > limit ? page.getLast().submissionNumber() : null));
    }

    @Transactional(readOnly = true)
    public String readSubmission(String actor, String workspace, String project, String taskId, String submissionId) {
        authorize(actor, workspace, project, false);
        find(project, taskId);
        return contracts.encode("TaskSubmission", tasks.submission(project, taskId, submissionId)
                .orElseThrow(() -> new ApiProblem(404, "RESOURCE_NOT_FOUND")));
    }

    private void requireDelivery(String workspace, String project, TaskDeliveryInput delivery) {
        if (delivery.summary().isBlank() || delivery.summary().getBytes(StandardCharsets.UTF_8).length > 8 * 1024) {
            throw new ApiProblem(400, "INVALID_REQUEST");
        }
        String json = contracts.encode("TaskDeliveryInput", delivery);
        if (json.getBytes(StandardCharsets.UTF_8).length > 32 * 1024) throw new ApiProblem(413, "PAYLOAD_TOO_LARGE");
        var repositoryIds = new HashSet<String>();
        for (var repository : delivery.repositories()) {
            requireWebUrl(repository.repositoryUrl());
            if (repository.pullRequestUrl() != null) requireWebUrl(repository.pullRequestUrl());
            if (repository.repositoryId() == null) continue;
            if (!repositoryIds.add(repository.repositoryId())) throw new ApiProblem(400, "INVALID_REQUEST");
            policy.requireRepository(workspace, repository.repositoryId());
            if (!projects.referenceExists(project, repository.repositoryId())) throw new ApiProblem(404, "RESOURCE_NOT_FOUND");
        }
        var selectedSnapshots = delivery.snapshotIds().stream().map(snapshot -> snapshots.findInProject(project, snapshot)
                .orElseThrow(() -> new ApiProblem(404, "RESOURCE_NOT_FOUND"))).toList();
        var receipt = delivery.conversationReceipt();
        if (receipt == null) return; // 纯摘要/链接/ready附件和既有快照不依赖来源会话是否空闲或有新轮。
        var source = conversations.findById(receipt.conversationId()).filter(c -> workspace.equals(c.workspaceId()) && project.equals(c.projectId()))
                .orElseThrow(() -> new ApiProblem(404, "RESOURCE_NOT_FOUND"));
        if (receipt.fromSequence() < 1 || receipt.fromSequence() > receipt.throughSequence()) throw new ApiProblem(400, "INVALID_REQUEST");
        if (receipt.throughSequence() > source.syncedSequence()) throw new ApiProblem(409, "TASK_SYNC_PENDING");
        if (selectedSnapshots.stream().noneMatch(s -> s.sourceConversationId().equals(source.id())
                && s.fromSequence() == receipt.fromSequence() && s.toSequence() == receipt.throughSequence())) throw new ApiProblem(409, "TASK_SYNC_PENDING");
    }

    private Attachment requireReadyAttachment(String project, String id, boolean lock) {
        var file = attachments.find(project, id, lock).orElseThrow(() -> new ApiProblem(404, "RESOURCE_NOT_FOUND"));
        if (file.status() != Attachment.READY) throw new ApiProblem(409, "ATTACHMENT_NOT_READY");
        return file;
    }

    private static void requireWebUrl(String value) {
        try {
            var uri = URI.create(value);
            if (!List.of("http", "https").contains(uri.getScheme()) || uri.getHost() == null || uri.getRawUserInfo() != null) throw new IllegalArgumentException();
        } catch (IllegalArgumentException invalid) { throw new ApiProblem(400, "INVALID_REQUEST"); }
    }

    private record SubmissionPrecheck(String response, List<Attachment> files) {}

    /** 原发起人离开或停用后，当前有效 Project owner 承接职责，原作者不转名。 */
    private boolean canActForCreator(String actor, String workspace, String project, String creator) {
        if (actor.equals(creator)) return true;
        return !isActiveWorkspaceMember(workspace, creator)
                && policy.requireProject(workspace, project).ownerUserId().equals(actor);
    }

    private boolean isActiveWorkspaceMember(String workspace, String userId) {
        return identity.memberExists(workspace, userId)
                && identity.findUserById(userId).filter(User::enabled).isPresent();
    }

    private void authorize(String actor, String workspace, String project, boolean writing) {
        policy.requireWorkspaceMember(workspace, actor);
        if (writing) attachments.lockProject(project);
        var target = policy.requireProject(workspace, project);
        policy.requireActiveMember(project, actor);
        if (writing && target.status() == ProjectStatus.ARCHIVED) throw new ApiProblem(409, "PROJECT_ARCHIVED");
    }

    private TaskStore.StoredTask find(String project, String id) {
        return tasks.find(project, id).orElseThrow(() -> new ApiProblem(404, "RESOURCE_NOT_FOUND"));
    }

    private TaskStore.StoredTask requireVersion(String project, String id, long expectedVersion) {
        var task = find(project, id);
        if (task.summary().version() != expectedVersion) throw new ApiProblem(409, "VERSION_CONFLICT");
        return task;
    }

    private String save(String actor, String workspace, TaskStore.StoredTask task, String kind, String description,
                        TaskStatus target, String conversationId, String note, String submissionId) {
        var before = task.summary();
        long now = System.currentTimeMillis();
        if (!tasks.update(before.projectId(), before.taskId(), before.version(), description, target, conversationId, now)) {
            throw new ApiProblem(409, "VERSION_CONFLICT");
        }
        var after = new TaskSummary(before.taskId(), before.projectId(), before.title(), before.creatorId(),
                before.assigneeId(), target.wire, before.version() + 1, conversationId, before.createdAtMs(), now);
        tasks.append(after.taskId(), new TaskTransition(kind, actor, before.status(), target.wire, after.version(),
                note, "", now, null, submissionId));
        publish("task.changed", actor, workspace, after);
        if ("transition".equals(kind)) {
            syncExternalQueueOnTransition(actor, workspace, before, after, target, now);
        }
        return encode(new TaskStore.StoredTask(after, description));
    }

    private void syncExternalQueueOnTransition(String actor, String workspace, TaskSummary before,
                                               TaskSummary after, TaskStatus target, long now) {
        TaskStatus from = TaskStatus.parse(before.status());
        if (from == TaskStatus.TODO && target == TaskStatus.DOING) {
            externalEnqueuer.cancelPendingForTaskAndUser(after.taskId(), actor, now);
        } else if (from == TaskStatus.DOING && target == TaskStatus.REVIEW) {
            String effectiveCreator = resolveEffectiveCreator(workspace, after.projectId(), after.creatorId());
            externalEnqueuer.enqueueTaskEvent(
                    workspace, after.projectId(), after.taskId(), "task.review_requested",
                    effectiveCreator, actor, ExternalNotificationRepository.URGENCY_URGENT,
                    after.title(), now);
        } else if (from == TaskStatus.REVIEW && target == TaskStatus.TODO) {
            externalEnqueuer.cancelPendingForTask(after.taskId(), now);
            externalEnqueuer.enqueueTaskEvent(
                    workspace, after.projectId(), after.taskId(), "task.returned",
                    after.assigneeId(), actor, ExternalNotificationRepository.URGENCY_NORMAL,
                    after.title(), now);
        } else if (target == TaskStatus.DONE || target == TaskStatus.CANCELLED) {
            externalEnqueuer.cancelPendingForTask(after.taskId(), now);
        }
    }

    private String resolveEffectiveCreator(String workspace, String projectId, String creatorId) {
        return isActiveWorkspaceMember(workspace, creatorId)
                ? creatorId
                : policy.requireProject(workspace, projectId).ownerUserId();
    }

    private void publish(String type, String actor, String workspace, TaskSummary task) {
        // 原发起人离开团队或停用后，将验收/变更通知投递给当前有效的 Project owner 代管，不改任务原作者归属。
        String effectiveCreator = resolveEffectiveCreator(workspace, task.projectId(), task.creatorId());
        notifications.publish(type, task.taskId(), Map.of(
                "workspaceId", workspace, "projectId", task.projectId(), "actorId", actor,
                "creatorId", effectiveCreator, "assigneeId", task.assigneeId()));
    }

    private String encode(TaskStore.StoredTask task) {
        return contracts.encode("TaskDetail", tasks.detail(task));
    }

    private String write(String project, String actor, String requestId, String fingerprint, Supplier<String> action) {
        var receipt = tasks.claim(project, actor, requestId, fingerprint);
        if (!fingerprint.equals(receipt.fingerprint())) throw new ApiProblem(409, "REQUEST_ID_CONFLICT");
        if (!receipt.response().isEmpty()) return receipt.response();
        String response = action.get();
        tasks.remember(project, actor, requestId, response);
        return response;
    }

    private static void requireState(TaskSummary task, TaskStatus expected) {
        if (!expected.wire.equals(task.status())) throw new ApiProblem(409, "TASK_STATE_CONFLICT");
    }

    private static String requireText(String input) {
        if (input.isBlank()) throw new ApiProblem(400, "INVALID_REQUEST");
        return input.strip();
    }
}
