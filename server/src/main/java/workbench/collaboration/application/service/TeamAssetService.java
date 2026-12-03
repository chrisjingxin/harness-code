package workbench.collaboration.application.service;

import java.util.*;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import workbench.collaboration.application.port.NotificationPort;
import workbench.collaboration.domain.access.ProjectAccessPolicy;
import workbench.collaboration.domain.asset.TeamAssetScanner;
import workbench.collaboration.infrastructure.contract.Contracts;
import workbench.collaboration.infrastructure.persistence.TeamAssetStore;
import workbench.collaboration.infrastructure.persistence.WorkspaceOperationRequests;
import workbench.collaboration.interfaces.ApiProblem;
import workbench.collaboration.interfaces.dto.TeamAssetDtos.*;

/**
 * 团队资产发布业务：当前成员/角色 → 私人提议与静态扫描 → 基线审核 → 固定版/通知/回执同事务。 本服务只保存共享安全材料，不持有个人密钥，不访问 MCP 目标或执行 Skill 脚本。
 */
@Service
public class TeamAssetService {
  private final ProjectAccessPolicy policy;
  private final TeamAssetStore store;
  private final WorkspaceOperationRequests requests;
  private final Contracts contracts;
  private final TeamAssetScanner scanner;
  private final NotificationPort notifications;

  public TeamAssetService(
      ProjectAccessPolicy policy,
      TeamAssetStore store,
      WorkspaceOperationRequests requests,
      Contracts contracts,
      TeamAssetScanner scanner,
      NotificationPort notifications) {
    this.policy = policy;
    this.store = store;
    this.requests = requests;
    this.contracts = contracts;
    this.scanner = scanner;
    this.notifications = notifications;
  }

  private <T> T input(String type, String raw, Class<T> target) {
    if (!contracts.valid(type, raw)) throw new ApiProblem(400, "INVALID_REQUEST");
    return contracts.decode(type, raw, target);
  }

  private TeamAsset find(String ws, String id) {
    return store.item(ws, id).orElseThrow(() -> new ApiProblem(404, "RESOURCE_NOT_FOUND"));
  }

  private TeamAssetProposal proposal(String ws, String id) {
    return store.proposal(ws, id).orElseThrow(() -> new ApiProblem(404, "RESOURCE_NOT_FOUND"));
  }

  private void owner(String actor, TeamAssetProposal p) {
    if (!actor.equals(p.proposerId())) throw new ApiProblem(404, "RESOURCE_NOT_FOUND");
  }

  private void readable(String actor, String ws, TeamAssetProposal p) {
    if (!actor.equals(p.proposerId())) {
      if (p.submittedAtMs() == null) throw new ApiProblem(404, "RESOURCE_NOT_FOUND");
      try {
        policy.requireWorkspaceAdmin(ws, actor);
      } catch (ApiProblem denied) {
        if (denied.code.equals("WORKSPACE_ADMIN_REQUIRED"))
          throw new ApiProblem(404, "RESOURCE_NOT_FOUND");
        throw denied;
      }
    }
  }

  private String detail(TeamAssetProposal p) {
    return contracts.encode("TeamAssetProposalDetail", store.detail(p, "", 50));
  }

  private void repos(String ws, List<String> repos) {
    if (new HashSet<>(repos).size() != repos.size()) throw new ApiProblem(400, "INVALID_REQUEST");
    for (var repo : repos) policy.requireActiveRepository(ws, repo);
  }

  private AssetScanReport scan(TeamAssetCandidate c) {
    var report = scanner.scan(c);
    if (report.verdict().equals("blocked"))
      throw new ApiProblem(422, "ASSET_SCAN_BLOCKED", null, report);
    return report;
  }

  private TeamAsset candidate(String ws, TeamAssetProposalContent c, boolean submitting) {
    repos(ws, c.candidate().scope().repositoryIds());
    if (c.intent().equals("new")) {
      if (c.targetAssetId() != null
          || c.baseVersionId() != null
          || c.expectedAssetRevision() != null) throw new ApiProblem(400, "INVALID_REQUEST");
      if (submitting && store.keyExists(ws, c.candidate().key()))
        throw new ApiProblem(409, "ASSET_KEY_EXISTS");
      return null;
    }
    if (c.targetAssetId() == null || c.baseVersionId() == null || c.expectedAssetRevision() == null)
      throw new ApiProblem(400, "INVALID_REQUEST");
    var item = find(ws, c.targetAssetId());
    if (store.version(item.assetId(), c.baseVersionId()).isEmpty())
      throw new ApiProblem(404, "RESOURCE_NOT_FOUND");
    if (!item.key().equals(c.candidate().key()) || !item.kind().equals(c.candidate().kind()))
      throw new ApiProblem(400, "INVALID_REQUEST");
    if (submitting
        && (!item.currentVersionId().equals(c.baseVersionId())
            || item.revision() != c.expectedAssetRevision()))
      throw new ApiProblem(409, "ASSET_BASE_CHANGED");
    return item;
  }

  private void changed(String ws, String actor, TeamAssetProposal p) {
    notifications.publish(
        "team_asset_proposal.updated",
        p.proposalId(),
        Map.of("workspaceId", ws, "actorId", actor, "assetProposalAuthorId", p.proposerId()));
  }

  /** 成员提交已扫描候选；submit 决定是否向管理员开放。高危报告返回422，成功提议与回执共事务。 */
  @Transactional
  public String create(String actor, String ws, String raw) {
    policy.requireWorkspaceMember(ws, actor);
    var in = input("TeamAssetProposalCreateRequest", raw, TeamAssetProposalCreateRequest.class);
    if (in.content().candidate().kind().equals("mcp")
        && raw.getBytes(java.nio.charset.StandardCharsets.UTF_8).length > 65536)
      throw new ApiProblem(413, "PAYLOAD_TOO_LARGE");
    var report = scan(in.content().candidate());
    return requests.once(
        ws,
        actor,
        in.requestId(),
        "team_asset:create",
        in,
        () -> {
          candidate(ws, in.content(), in.submit());
          String id = UUID.randomUUID().toString();
          store.create(ws, actor, id, in.content(), report, in.submit());
          var p = proposal(ws, id);
          if (in.submit()) changed(ws, actor, p);
          return detail(p);
        });
  }

  /** 只读取本人或当前管理员可见的提交快照；未知/无权条目404，事件沿游标分页。 */
  @Transactional(readOnly = true)
  public String readProposal(String actor, String ws, String id, String after, int limit) {
    policy.requireWorkspaceMember(ws, actor);
    var p = proposal(ws, id);
    readable(actor, ws, p);
    return contracts.encode("TeamAssetProposalDetail", store.detail(p, after, limit));
  }

  /** 按本人/管理员审核视图读取元数据；无管理员资格的审核列表403，不批量加载包正文。 */
  @Transactional(readOnly = true)
  public String proposals(
      String actor, String ws, String view, String status, String after, int limit) {
    policy.requireWorkspaceMember(ws, actor);
    boolean review = view.equals("review");
    if (review) policy.requireWorkspaceAdmin(ws, actor);
    var rows = store.proposals(ws, actor, review, status, after, limit + 1);
    var page = rows.subList(0, Math.min(limit, rows.size()));
    return contracts.encode(
        "TeamAssetProposalListResponse",
        new TeamAssetProposalListResponse(
            page, rows.size() > limit ? page.getLast().proposalId() : null));
  }

  /** 作者仅可修改草稿/退回提议；先重扫再核对 expectedRevision，冲突不覆盖当前候选。 */
  @Transactional
  public String edit(String actor, String ws, String id, String raw) {
    policy.requireWorkspaceMember(ws, actor);
    var p = proposal(ws, id);
    owner(actor, p);
    var in = input("TeamAssetProposalUpdateRequest", raw, TeamAssetProposalUpdateRequest.class);
    if (in.content().candidate().kind().equals("mcp")
        && raw.getBytes(java.nio.charset.StandardCharsets.UTF_8).length > 65536)
      throw new ApiProblem(413, "PAYLOAD_TOO_LARGE");
    var report = scan(in.content().candidate());
    return requests.once(
        ws,
        actor,
        in.requestId(),
        "team_asset:edit:" + id,
        in,
        () -> {
          ProposalTransitions.revision(p.revision(), in.expectedRevision());
          ProposalTransitions.require(p.status(), "draft", "returned");
          candidate(ws, in.content(), false);
          store.change(
              p, actor, p.status(), in.content(), report, p.lastReason(), null, null, null, false);
          return detail(proposal(ws, id));
        });
  }

  /** 作者提交或撤回当前修订；提交须明确共享并复核发布基线，重复请求重放同一结果。 */
  @Transactional
  public String action(String actor, String ws, String id, String action, String raw) {
    policy.requireWorkspaceMember(ws, actor);
    var p = proposal(ws, id);
    owner(actor, p);
    var in = input("TeamAssetProposalActionRequest", raw, TeamAssetProposalActionRequest.class);
    return requests.once(
        ws,
        actor,
        in.requestId(),
        "team_asset:" + action + ":" + id,
        in,
        () -> {
          ProposalTransitions.revision(p.revision(), in.expectedRevision());
          AssetScanReport report = p.scanReport();
          if (action.equals("submit")) {
            ProposalTransitions.require(p.status(), "draft", "returned");
            if (!in.confirmShare()) throw new ApiProblem(400, "INVALID_REQUEST");
            candidate(ws, p.content(), true);
            report = scan(p.content().candidate());
          } else ProposalTransitions.require(p.status(), "draft", "returned", "submitted");
          store.change(
              p,
              actor,
              action.equals("submit") ? "submitted" : "withdrawn",
              p.content(),
              report,
              "",
              null,
              null,
              null,
              true);
          var updated = proposal(ws, id);
          if (updated.submittedAtMs() != null) changed(ws, actor, updated);
          return detail(updated);
        });
  }

  /** 管理员审核固定修订/基线；退回带理由，批准须当前规则和全部review风险确认，发布后版本不可变。 */
  @Transactional
  public String review(String actor, String ws, String id, String raw) {
    policy.requireWorkspaceAdmin(ws, actor);
    var in = input("TeamAssetProposalReviewRequest", raw, TeamAssetProposalReviewRequest.class);
    return requests.once(
        ws,
        actor,
        in.requestId(),
        "team_asset:review:" + id,
        in,
        () -> {
          var p = proposal(ws, id);
          if (p.submittedAtMs() == null) throw new ApiProblem(404, "RESOURCE_NOT_FOUND");
          ProposalTransitions.revision(p.revision(), in.expectedRevision());
          ProposalTransitions.require(p.status(), "submitted");
          if (in.note().isBlank()) throw new ApiProblem(400, "REVIEW_REASON_REQUIRED");
          if (in.decision().equals("return")) {
            store.change(
                p,
                actor,
                "returned",
                p.content(),
                p.scanReport(),
                in.note(),
                null,
                null,
                actor,
                true);
            changed(ws, actor, p);
            return detail(proposal(ws, id));
          }
          if (!p.proposerActive()) throw new ApiProblem(409, "PROPOSER_MEMBERSHIP_CHANGED");
          var existing = candidate(ws, p.content(), true);
          var report = scan(p.content().candidate());
          if (!Objects.equals(in.baseVersionId(), p.content().baseVersionId())
              || !Objects.equals(in.expectedAssetRevision(), p.content().expectedAssetRevision()))
            throw new ApiProblem(409, "ASSET_BASE_CHANGED");
          if (!scanner.version().equals(in.ruleSetVersion())
              || !report.contentDigest().equals(in.contentDigest()))
            throw new ApiProblem(409, "ASSET_RULESET_UNSUPPORTED");
          var risks =
              report.findings().stream()
                  .filter(f -> f.severity().equals("review"))
                  .map(
                      f ->
                          f.ruleId()
                              + "@"
                              + f.location()
                              + ":"
                              + (f.line() == null ? "" : f.line()))
                  .collect(java.util.stream.Collectors.toSet());
          if (!new HashSet<>(in.confirmedRiskIds()).equals(risks))
            throw new ApiProblem(400, "INVALID_REQUEST");
          var version = store.publish(ws, actor, p, report, existing);
          store.change(
              p,
              actor,
              "published",
              p.content(),
              report,
              in.note(),
              version.assetId(),
              version.versionId(),
              actor,
              true);
          changed(ws, actor, p);
          notifications.publish(
              "team_asset.updated", version.assetId(), Map.of("workspaceId", ws, "actorId", actor));
          return detail(proposal(ws, id));
        });
  }

  /** 当前成员按具名条目读取当前固定版；下架保留人工历史阅读，不代表可激活。 */
  @Transactional(readOnly = true)
  public String read(String actor, String ws, String id) {
    policy.requireWorkspaceMember(ws, actor);
    var item = find(ws, id);
    return contracts.encode(
        "TeamAssetDetail",
        new TeamAssetDetail(item, store.version(id, item.currentVersionId()).orElseThrow()));
  }

  /** 当前成员读取曾发布的指定固定版本，版本不属于该条目时404。 */
  @Transactional(readOnly = true)
  public String version(String actor, String ws, String id, String version) {
    policy.requireWorkspaceMember(ws, actor);
    find(ws, id);
    return contracts.encode(
        "TeamAssetVersion",
        store.version(id, version).orElseThrow(() -> new ApiProblem(404, "RESOURCE_NOT_FOUND")));
  }

  /** 当前成员分页读取固定版本元数据；正文由单版接口按需读取。 */
  @Transactional(readOnly = true)
  public String versions(String actor, String ws, String id, String after, int limit) {
    policy.requireWorkspaceMember(ws, actor);
    find(ws, id);
    var rows = store.versions(id, after, limit + 1);
    var page = rows.subList(0, Math.min(limit, rows.size()));
    return contracts.encode(
        "TeamAssetVersionListResponse",
        new TeamAssetVersionListResponse(
            page, rows.size() > limit ? page.getLast().versionId() : null));
  }

  /** 当前成员读取已发布目录，可筛类型/范围；下架目录仅管理员可见，私人提议不参与。 */
  @Transactional(readOnly = true)
  public String list(
      String actor,
      String ws,
      String kind,
      String query,
      String state,
      String after,
      int limit,
      String scopeMode,
      List<String> repositories) {
    policy.requireWorkspaceMember(ws, actor);
    if (state.equals("withdrawn")) policy.requireWorkspaceAdmin(ws, actor);
    repos(ws, repositories);
    var rows =
        store.list(
            ws, kind, query, state, after, limit + 1, scopeMode.equals("applicable"), repositories);
    var page = rows.subList(0, Math.min(limit, rows.size()));
    return contracts.encode(
        "TeamAssetListResponse",
        new TeamAssetListResponse(page, rows.size() > limit ? page.getLast().assetId() : null));
  }

  /** 管理员核对当前revision并记录下架理由；停止所有旧版后续激活，保留版本正文。 */
  @Transactional
  public String withdraw(String actor, String ws, String id, String raw) {
    policy.requireWorkspaceAdmin(ws, actor);
    var in = input("TeamAssetWithdrawRequest", raw, TeamAssetWithdrawRequest.class);
    return requests.once(
        ws,
        actor,
        in.requestId(),
        "team_asset:withdraw-item:" + id,
        in,
        () -> {
          var item = find(ws, id);
          ProposalTransitions.revision(item.revision(), in.expectedRevision());
          if (!item.state().equals("published")) throw new ApiProblem(409, "ASSET_WITHDRAWN");
          if (in.note().isBlank()) throw new ApiProblem(400, "REVIEW_REASON_REQUIRED");
          store.withdraw(id, actor, in.note());
          notifications.publish(
              "team_asset.updated", id, Map.of("workspaceId", ws, "actorId", actor));
          return read(actor, ws, id);
        });
  }

  /** 当前成员逐项确认已选版本现态/范围/规则；只返回激活摘要，不探测MCP、不执行Skill。 */
  @Transactional(readOnly = true)
  public String resolve(String actor, String ws, String raw) {
    policy.requireWorkspaceMember(ws, actor);
    var in = input("TeamAssetResolveRequest", raw, TeamAssetResolveRequest.class);
    if (!scanner.version().equals(in.ruleSetVersion()))
      throw new ApiProblem(409, "ASSET_RULESET_UNSUPPORTED");
    repos(ws, in.repositoryIds());
    var out = new ArrayList<TeamAssetResolution>();
    for (var selection : in.selections()) {
      var item = find(ws, selection.assetId());
      var version = store.version(item.assetId(), selection.versionId());
      String status;
      AssetScanReport report = null;
      if (item.state().equals("withdrawn")) status = "withdrawn";
      else if (version.isEmpty()) status = "version_unavailable";
      else if (version.get().candidate().scope().kind().equals("repositories")
          && Collections.disjoint(
              version.get().candidate().scope().repositoryIds(), in.repositoryIds()))
        status = "not_applicable";
      else {
        report = scanner.scan(version.get().candidate());
        status = report.verdict().equals("blocked") ? "scan_blocked" : "ready";
      }
      out.add(
          new TeamAssetResolution(
              item.assetId(),
              selection.versionId(),
              status,
              item.currentVersionId(),
              item.revision(),
              version.map(TeamAssetVersion::contentDigest).orElse(null),
              status.equals("scan_blocked") ? report : null));
    }
    return contracts.encode(
        "TeamAssetResolveResponse", new TeamAssetResolveResponse(out, scanner.version()));
  }
}
