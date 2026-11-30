package workbench.collaboration.domain.attachment;

/**
 * 共享附件的持久事实。uploading 只代表预约，完整对象落盘并经再次鉴权后才能成为 ready。
 * removed 在物理回收确认前仍计费，避免删除失败时反复释放项目容量。
 */
public record Attachment(String id, String projectId, String uploaderId, String sourceConversationId,
                         String name, String contentType, long sizeBytes, String sha256, String objectKey,
                         int status, String requestId, String fingerprint, long createdAtMs,
                         long readyAtMs, long expiresAtMs, long reclaimedAtMs) {
    public static final int UPLOADING = 1;
    public static final int READY = 2;
    public static final int REMOVED = 3;
    public static final long MAX_BYTES = 20L * 1024 * 1024;
    public static final long PROJECT_QUOTA = 1024L * 1024 * 1024;
    public static final long RESERVATION_MS = 24L * 60 * 60 * 1000;
}
