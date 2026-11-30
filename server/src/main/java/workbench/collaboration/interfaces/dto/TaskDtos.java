package workbench.collaboration.interfaces.dto;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.List;

/** 项目 Task 的 HTTP 形状。材料只存可回读的固定版本标识。 */
public final class TaskDtos {
    private TaskDtos() {}

    public record KnowledgeRef(String knowledgeId, String versionId) {}
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record TaskCreateRequest(String title, String description, String assigneeId, String requestId,
                                    List<String> snapshotIds, List<KnowledgeRef> knowledgeRefs) {}
    public record TaskPatchRequest(String description, long expectedVersion, String requestId) {}
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record TaskTransitionRequest(String targetStatus, long expectedVersion, String requestId,
                                        String note, TaskDeliveryInput delivery) {}
    public record TaskConversationRequest(String conversationId, long expectedVersion, String requestId) {}

    public record TaskSummary(String taskId, String projectId, String title, String creatorId, String assigneeId,
                              String status, long version, String conversationId, long createdAtMs, long updatedAtMs) {}
    public record TaskTransition(String kind, String actorId, String fromStatus, String toStatus, long version,
                                 String note, String commitSha, long occurredAtMs, TaskHandoff handoff, String submissionId) {}
    public record TaskHandoff(String fromAssigneeId,String toAssigneeId,String previousConversationId) {}
    public record TaskDetail(TaskSummary task, String description, List<String> snapshotIds,
                             List<KnowledgeRef> knowledgeRefs, List<TaskTransition> transitions, TaskSubmission latestSubmission) {}
    public record TaskListResponse(List<TaskSummary> tasks, String nextAfterId) {}

    /** 交付只保存用户确认的固定材料；会话来源不自动成为交付内容。 */
    public record TaskDeliveryRepository(String repositoryId, String repositoryUrl, String branch,
                                         String commitSha, String pullRequestUrl) {}
    public record TaskConversationReceipt(String conversationId, long fromSequence, long throughSequence) {}
    public record TaskDeliveryInput(String summary, List<TaskDeliveryRepository> repositories, List<String> snapshotIds,
                                     List<String> attachmentIds, TaskConversationReceipt conversationReceipt) {}
    public record TaskSubmissionSummary(String submissionId, String taskId, String projectId, long submissionNumber,
                                        long taskVersion, String submittedByUserId, long submittedAtMs, String summary) {}
    public record TaskSubmission(String submissionId, String taskId, String projectId, long submissionNumber,
                                 long taskVersion, String submittedByUserId, long submittedAtMs, TaskDeliveryInput delivery,
                                 List<AttachmentDtos.AttachmentSummary> attachments) {}
    public record TaskSubmissionListResponse(List<TaskSubmissionSummary> items, Long nextAfterNumber) {}
}
