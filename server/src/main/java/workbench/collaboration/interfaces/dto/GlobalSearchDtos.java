package workbench.collaboration.interfaces.dto;

import java.util.List;

/** 用户搜索的同源 DTO，对齐 collaboration.schema.json；不承载本机材料、ES 原包或身份参数。 */
public final class GlobalSearchDtos {
    private GlobalSearchDtos() {}
    public record SearchMatchRange(int start, int end) {}
    public record CachedSearchSource(String workspaceId, String projectId, String conversationId) {}
    public record GlobalSearchAfter(String source, String cursor) {}
    @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
    public record GlobalSearchRequest(String query, String workspaceId, String projectId, List<String> types,
                                      GlobalSearchAfter after, List<CachedSearchSource> cachedSources) {}
    /** 仅下列三个 record 可作定位器，序列化只输出对应来源的业务字段。 */
    @com.fasterxml.jackson.annotation.JsonTypeInfo(use = com.fasterxml.jackson.annotation.JsonTypeInfo.Id.NAME,
            include = com.fasterxml.jackson.annotation.JsonTypeInfo.As.EXISTING_PROPERTY, property = "kind", visible = true)
    @com.fasterxml.jackson.annotation.JsonSubTypes({
            @com.fasterxml.jackson.annotation.JsonSubTypes.Type(value = SharedMessageLocator.class, name = "shared_message"),
            @com.fasterxml.jackson.annotation.JsonSubTypes.Type(value = KnowledgeLocator.class, name = "knowledge"),
            @com.fasterxml.jackson.annotation.JsonSubTypes.Type(value = TaskLocator.class, name = "task") })
    public sealed interface CloudSearchLocator permits SharedMessageLocator, KnowledgeLocator, TaskLocator {}
    public record SharedMessageLocator(String kind, String conversationId, Long sequence) implements CloudSearchLocator {}
    public record KnowledgeLocator(String kind, String knowledgeId, String versionId) implements CloudSearchLocator {}
    public record TaskLocator(String kind, String taskId) implements CloudSearchLocator {}
    public record CloudSearchHit(String kind, String key, String workspaceId, String workspaceName,
                                 String projectId, String projectName, String title, long updatedAtMs,
                                 String snippet, List<SearchMatchRange> matchRanges, CloudSearchLocator locator) {}
    public record CloudSearchSourceStatus(String source, String state, String message) {}
    public record CloudSearchGroup(String source, List<CloudSearchHit> items, String nextAfter) {}
    public record GlobalSearchResponse(List<CloudSearchGroup> groups, List<CloudSearchSourceStatus> sources,
                                       List<CachedSearchSource> authorizedCachedSources, List<String> authorizedWorkspaceIds) {}
}
