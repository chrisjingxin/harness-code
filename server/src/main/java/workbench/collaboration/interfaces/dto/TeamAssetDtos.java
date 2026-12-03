package workbench.collaboration.interfaces.dto;

import java.util.List;

/** 团队资产的封闭线上形状；凭据仅描述槽，不接收成员秘密或本机路径。 */
public final class TeamAssetDtos {
  private TeamAssetDtos() {}

  /** AssetFinding：与同名资产契约一一对应。 */
  public record AssetFinding(
      String ruleId, String severity, String location, Long line, String message) {}

  /** AssetScanReport：与同名资产契约一一对应。 */
  public record AssetScanReport(
      String ruleSetVersion,
      String contentDigest,
      long checkedAtMs,
      String verdict,
      List<AssetFinding> findings) {}

  /** SkillFile：与同名资产契约一一对应。 */
  public record SkillFile(String path, String text, String sha256) {}

  /** SkillBundle：与同名资产契约一一对应。 */
  public record SkillBundle(List<SkillFile> files, String sha256) {}

  /** AssetLocalValue：与同名资产契约一一对应。 */
  public record AssetLocalValue(String kind, String value) {}

  /** AssetNamedValue：与同名资产契约一一对应。 */
  public record AssetNamedValue(String name, AssetLocalValue binding) {}

  /** AssetSecretSlot：与同名资产契约一一对应。 */
  public record AssetSecretSlot(String key, String description) {}

  /** TeamMcpTemplate：与同名资产契约一一对应。 */
  public record TeamMcpTemplate(
      String transport,
      String url,
      String executableLabel,
      List<String> args,
      List<AssetNamedValue> headers,
      List<AssetNamedValue> env,
      List<AssetSecretSlot> secretSlots) {}

  /** TeamAssetCandidate：与同名资产契约一一对应。 */
  public record TeamAssetCandidate(
      String kind,
      String key,
      String title,
      String description,
      KnowledgeDtos.KnowledgeScope scope,
      List<String> declaredHosts,
      SkillBundle skill,
      TeamMcpTemplate mcp) {}

  /** TeamAsset：与同名资产契约一一对应。 */
  public record TeamAsset(
      String assetId,
      String workspaceId,
      String kind,
      String key,
      String title,
      String currentVersionId,
      long revision,
      String state,
      long updatedAtMs,
      String withdrawnBy,
      String withdrawReason) {}

  /** TeamAssetVersion：与同名资产契约一一对应。 */
  public record TeamAssetVersion(
      String versionId,
      String assetId,
      long number,
      String contentDigest,
      TeamAssetCandidate candidate,
      AssetScanReport scanReport,
      String proposerId,
      String reviewerId,
      long publishedAtMs,
      String proposalId) {}

  /** TeamAssetDetail：与同名资产契约一一对应。 */
  public record TeamAssetDetail(TeamAsset item, TeamAssetVersion current) {}

  /** TeamAssetListResponse：与同名资产契约一一对应。 */
  public record TeamAssetListResponse(List<TeamAsset> items, String nextAfterId) {}

  /** TeamAssetVersionListResponse：与同名资产契约一一对应。 */
  public record TeamAssetVersionListResponse(
      List<TeamAssetVersionSummary> versions, String nextAfterId) {}

  /** TeamAssetProposalContent：与同名资产契约一一对应。 */
  public record TeamAssetProposalContent(
      String intent,
      String targetAssetId,
      String baseVersionId,
      Long expectedAssetRevision,
      TeamAssetCandidate candidate) {}

  /** TeamAssetProposalCreateRequest：与同名资产契约一一对应。 */
  public record TeamAssetProposalCreateRequest(
      TeamAssetProposalContent content, boolean submit, String requestId) {}

  /** TeamAssetProposalUpdateRequest：与同名资产契约一一对应。 */
  public record TeamAssetProposalUpdateRequest(
      TeamAssetProposalContent content, long expectedRevision, String requestId) {}

  /** TeamAssetProposalActionRequest：与同名资产契约一一对应。 */
  public record TeamAssetProposalActionRequest(
      long expectedRevision, boolean confirmShare, String requestId) {}

  /** TeamAssetProposalReviewRequest：与同名资产契约一一对应。 */
  public record TeamAssetProposalReviewRequest(
      String decision,
      long expectedRevision,
      String baseVersionId,
      Long expectedAssetRevision,
      String ruleSetVersion,
      String contentDigest,
      List<String> confirmedRiskIds,
      String note,
      String requestId) {}

  /** TeamAssetWithdrawRequest：与同名资产契约一一对应。 */
  public record TeamAssetWithdrawRequest(long expectedRevision, String note, String requestId) {}

  /** TeamAssetProposal：与同名资产契约一一对应。 */
  public record TeamAssetProposal(
      String proposalId,
      String workspaceId,
      String proposerId,
      TeamAssetProposalContent content,
      AssetScanReport scanReport,
      long revision,
      String status,
      long createdAtMs,
      long updatedAtMs,
      Long submittedAtMs,
      String lastReason,
      String publishedAssetId,
      String publishedVersionId,
      String reviewerId,
      boolean proposerActive) {}

  /** TeamAssetProposalEvent：与同名资产契约一一对应。 */
  public record TeamAssetProposalEvent(
      String eventId,
      String kind,
      String actorId,
      String note,
      AssetScanReport scanReport,
      long occurredAtMs,
      String contentDigest) {}

  /** TeamAssetProposalDetail：与同名资产契约一一对应。 */
  public record TeamAssetProposalDetail(
      TeamAssetProposal proposal, List<TeamAssetProposalEvent> events, String nextAfterId) {}

  /** TeamAssetProposalListResponse：与同名资产契约一一对应。 */
  public record TeamAssetProposalListResponse(
      List<TeamAssetProposalSummary> items, String nextAfterId) {}

  /** TeamAssetResolveSelection：与同名资产契约一一对应。 */
  public record TeamAssetResolveSelection(String assetId, String versionId) {}

  /** TeamAssetResolveRequest：与同名资产契约一一对应。 */
  public record TeamAssetResolveRequest(
      List<TeamAssetResolveSelection> selections,
      List<String> repositoryIds,
      String ruleSetVersion) {}

  /** TeamAssetResolution：与同名资产契约一一对应。 */
  public record TeamAssetResolution(
      String assetId,
      String versionId,
      String status,
      String currentVersionId,
      Long assetRevision,
      String contentDigest,
      AssetScanReport scanReport) {}

  /** TeamAssetResolveResponse：与同名资产契约一一对应。 */
  public record TeamAssetResolveResponse(List<TeamAssetResolution> items, String ruleSetVersion) {}

  /** 固定版本列表只返回元数据，正文按版本单独读取。 */
  public record TeamAssetVersionSummary(
      String versionId,
      String assetId,
      long number,
      String contentDigest,
      String proposerId,
      String reviewerId,
      long publishedAtMs,
      String proposalId) {}

  /** 私人提议列表不批量返回包正文。 */
  public record TeamAssetProposalSummary(
      String proposalId,
      String workspaceId,
      String proposerId,
      long revision,
      String status,
      long updatedAtMs,
      Long submittedAtMs,
      boolean proposerActive,
      String title,
      String kind) {}
}
