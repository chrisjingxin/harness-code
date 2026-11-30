package workbench.collaboration.interfaces.dto;

import java.util.List;

/** 项目共享附件的唯一线上形状，不返回对象键、磁盘路径或可绕过鉴权的地址。 */
public final class AttachmentDtos {
    private AttachmentDtos() {}
    public record AttachmentCreateRequest(String requestId, String name, String contentType, long sizeBytes,
                                          String sha256, String sourceConversationId) {}
    public record AttachmentSummary(String attachmentId, String projectId, String sourceConversationId,
                                    String name, String contentType, long sizeBytes, String sha256,
                                    String uploadedByUserId, long createdAtMs, long readyAtMs) {}
    public record AttachmentDetail(String attachmentId, String projectId, String sourceConversationId,
                                   String name, String contentType, long sizeBytes, String sha256,
                                   String uploadedByUserId, long createdAtMs, Long readyAtMs,
                                   String state, Long expiresAtMs) {}
    public record AttachmentListQuery(String afterId, Integer limit, String sourceConversationId) {}
    public record AttachmentUsage(long usedBytes, long reservedBytes, long quotaBytes) {}
    public record AttachmentListResponse(List<AttachmentSummary> items, String nextAfterId, AttachmentUsage usage) {}
}
