package workbench.collaboration.infrastructure.persistence;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.LocalDateTime;
import java.util.*;
import javax.sql.DataSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import tools.jackson.databind.json.JsonMapper;
import workbench.collaboration.interfaces.dto.TeamAssetDtos.*;

/** 团队资产事实存储：公开不可变版本与私人审核快照分表；不保存本机配置/秘密。 上游先校验现态身份并锁团队 → 本类写入版本/事件 → 上游在同事务记通知/回执。 */
@Repository
public class TeamAssetStore {
  final JdbcTemplate jdbc;
  private final JsonMapper json = JsonMapper.builder().build();

  public TeamAssetStore(DataSource source) {
    jdbc = new JdbcTemplate(source);
  }

  private static String optional(String v) {
    return v == null || v.isEmpty() ? null : v;
  }

  private static String empty(String v) {
    return v == null ? "" : v;
  }

  private static long ms(ResultSet r, String col) throws SQLException {
    return Times.ms(r.getObject(col, LocalDateTime.class));
  }

  public long memberVersion(String ws, String actor) {
    return jdbc.queryForObject(
        "SELECT version FROM wb_workspace_member WHERE workspace_id=? AND user_id=?",
        Long.class,
        ws,
        actor);
  }

  public boolean active(String ws, String actor, long version) {
    return jdbc.queryForObject(
            "SELECT COUNT(*) FROM wb_workspace_member m JOIN wb_user u ON u.user_id=m.user_id AND"
                + " u.enabled=1 WHERE m.workspace_id=? AND m.user_id=? AND m.status=1 AND"
                + " m.version=?",
            Long.class,
            ws,
            actor,
            version)
        == 1;
  }

  private TeamAsset itemRow(ResultSet r) throws SQLException {
    return new TeamAsset(
        r.getString("asset_id"),
        r.getString("workspace_id"),
        r.getString("kind"),
        r.getString("asset_key"),
        r.getString("title"),
        r.getString("current_version_id"),
        r.getLong("revision"),
        r.getString("state"),
        ms(r, "updated_at"),
        optional(r.getString("withdrawn_by")),
        r.getString("withdraw_reason"));
  }

  public Optional<TeamAsset> item(String ws, String id) {
    return jdbc
        .query(
            "SELECT * FROM wb_team_asset_item WHERE workspace_id=? AND asset_id=?",
            (r, i) -> itemRow(r),
            ws,
            id)
        .stream()
        .findFirst();
  }

  public boolean keyExists(String ws, String key) {
    return jdbc.queryForObject(
            "SELECT COUNT(*) FROM wb_team_asset_item WHERE workspace_id=? AND asset_key=?",
            Long.class,
            ws,
            key)
        > 0;
  }

  private TeamAssetVersion versionRow(ResultSet r) throws SQLException {
    return new TeamAssetVersion(
        r.getString("version_id"),
        r.getString("asset_id"),
        r.getLong("number"),
        r.getString("content_digest"),
        json.readValue(r.getString("content"), TeamAssetCandidate.class),
        json.readValue(r.getString("scan_report"), AssetScanReport.class),
        r.getString("proposer_id"),
        r.getString("reviewer_id"),
        ms(r, "published_at"),
        r.getString("proposal_id"));
  }

  public Optional<TeamAssetVersion> version(String asset, String version) {
    return jdbc
        .query(
            "SELECT * FROM wb_team_asset_version WHERE asset_id=? AND version_id=?",
            (r, i) -> versionRow(r),
            asset,
            version)
        .stream()
        .findFirst();
  }

  public List<TeamAssetVersionSummary> versions(String asset, String after, int limit) {
    return jdbc.query(
        "SELECT"
            + " version_id,asset_id,number,content_digest,proposer_id,reviewer_id,published_at,proposal_id"
            + " FROM wb_team_asset_version WHERE asset_id=? AND version_id>? ORDER BY version_id"
            + " LIMIT ?",
        (r, i) ->
            new TeamAssetVersionSummary(
                r.getString(1),
                r.getString(2),
                r.getLong(3),
                r.getString(4),
                r.getString(5),
                r.getString(6),
                ms(r, "published_at"),
                r.getString(8)),
        asset,
        after,
        limit);
  }

  public List<TeamAsset> list(
      String ws,
      String kind,
      String query,
      String state,
      String after,
      int limit,
      boolean applicable,
      List<String> repositories) {
    var args = new ArrayList<Object>(List.of(ws, state, after));
    var where = new StringBuilder();
    if (kind != null) {
      where.append(" AND i.kind=?");
      args.add(kind);
    }
    if (query != null && !query.isBlank()) {
      where.append(" AND (LOCATE(?,i.title)>0 OR LOCATE(?,i.asset_key)>0)");
      args.add(query);
      args.add(query);
    }
    if (applicable) {
      where.append(" AND (v.scope_kind='workspace'");
      if (!repositories.isEmpty()) {
        where
            .append(
                " OR EXISTS (SELECT 1 FROM wb_team_asset_version_repository vr WHERE"
                    + " vr.version_id=v.version_id AND vr.repository_id IN (")
            .append(String.join(",", Collections.nCopies(repositories.size(), "?")))
            .append("))");
        args.addAll(repositories);
      }
      where.append(")");
    }
    args.add(limit);
    return jdbc.query(
        "SELECT i.* FROM wb_team_asset_item i JOIN wb_team_asset_version v ON"
            + " v.version_id=i.current_version_id AND v.asset_id=i.asset_id WHERE i.workspace_id=?"
            + " AND i.state=? AND i.asset_id>?"
            + where
            + " ORDER BY i.asset_id LIMIT ?",
        (r, i) -> itemRow(r),
        args.toArray());
  }

  private TeamAssetProposal proposalRow(ResultSet r) throws SQLException {
    var submitted = r.getObject("submitted_at", LocalDateTime.class);
    String ws = r.getString("workspace_id"), author = r.getString("proposer_id");
    return new TeamAssetProposal(
        r.getString("proposal_id"),
        ws,
        author,
        json.readValue(r.getString("content"), TeamAssetProposalContent.class),
        json.readValue(r.getString("scan_report"), AssetScanReport.class),
        r.getLong("revision"),
        r.getString("status"),
        ms(r, "created_at"),
        ms(r, "updated_at"),
        submitted == null ? null : Times.ms(submitted),
        r.getString("last_reason"),
        optional(r.getString("published_asset_id")),
        optional(r.getString("published_version_id")),
        optional(r.getString("reviewer_id")),
        active(ws, author, r.getLong("proposer_member_version")));
  }

  public Optional<TeamAssetProposal> proposal(String ws, String id) {
    return jdbc
        .query(
            "SELECT * FROM wb_team_asset_proposal WHERE workspace_id=? AND proposal_id=?",
            (r, i) -> proposalRow(r),
            ws,
            id)
        .stream()
        .findFirst();
  }

  public TeamAssetProposalDetail detail(TeamAssetProposal p, String after, int limit) {
    var rows =
        jdbc.query(
            "SELECT * FROM wb_team_asset_proposal_event WHERE proposal_id=? AND id>? ORDER BY id"
                + " LIMIT ?",
            (r, i) -> {
              var scan = json.readValue(r.getString("scan_report"), AssetScanReport.class);
              return new TeamAssetProposalEvent(
                  r.getString("id"),
                  r.getString("kind"),
                  r.getString("actor_id"),
                  r.getString("note"),
                  scan,
                  ms(r, "occurred_at"),
                  scan.contentDigest());
            },
            p.proposalId(),
            after.isEmpty() ? 0 : Long.parseLong(after),
            limit + 1);
    var page = rows.subList(0, Math.min(limit, rows.size()));
    return new TeamAssetProposalDetail(
        p, page, rows.size() > limit ? page.getLast().eventId() : null);
  }

  public List<TeamAssetProposalSummary> proposals(
      String ws, String actor, boolean review, String status, String after, int limit) {
    var args = new ArrayList<Object>(List.of(ws, after));
    String where = review ? " AND submitted_at IS NOT NULL" : " AND proposer_id=?";
    if (!review) args.add(actor);
    if (status != null) {
      where += " AND status=?";
      args.add(status);
    }
    args.add(limit);
    return jdbc.query(
        "SELECT"
            + " proposal_id,workspace_id,proposer_id,proposer_member_version,revision,status,updated_at,submitted_at,JSON_UNQUOTE(JSON_EXTRACT(content,'$.candidate.title'))"
            + " title,JSON_UNQUOTE(JSON_EXTRACT(content,'$.candidate.kind')) kind FROM"
            + " wb_team_asset_proposal WHERE workspace_id=? AND proposal_id>?"
            + where
            + " ORDER BY proposal_id LIMIT ?",
        (r, i) -> {
          var t = r.getObject("submitted_at", LocalDateTime.class);
          return new TeamAssetProposalSummary(
              r.getString("proposal_id"),
              ws,
              r.getString("proposer_id"),
              r.getLong("revision"),
              r.getString("status"),
              ms(r, "updated_at"),
              t == null ? null : Times.ms(t),
              active(ws, r.getString("proposer_id"), r.getLong("proposer_member_version")),
              r.getString("title"),
              r.getString("kind"));
        },
        args.toArray());
  }

  public void create(
      String ws,
      String author,
      String id,
      TeamAssetProposalContent c,
      AssetScanReport report,
      boolean submit) {
    jdbc.update(
        "INSERT INTO"
            + " wb_team_asset_proposal(proposal_id,workspace_id,proposer_id,proposer_member_version,content,scan_report,revision,status,created_at,updated_at,submitted_at,last_reason,published_asset_id,published_version_id,reviewer_id)"
            + " VALUES(?,?,?,?,?,?,1,?,NOW(3),NOW(3),?,'','','','')",
        id,
        ws,
        author,
        memberVersion(ws, author),
        json.writeValueAsString(c),
        json.writeValueAsString(report),
        submit ? "submitted" : "draft",
        submit ? LocalDateTime.now() : null);
    if (submit) event(id, author, "submitted", "", c, report);
  }

  public void change(
      TeamAssetProposal p,
      String actor,
      String status,
      TeamAssetProposalContent c,
      AssetScanReport report,
      String note,
      String asset,
      String version,
      String reviewer,
      boolean event) {
    jdbc.update(
        "UPDATE wb_team_asset_proposal SET"
            + " content=?,scan_report=?,status=?,revision=revision+1,updated_at=NOW(3),submitted_at=CASE"
            + " WHEN ?='submitted' THEN NOW(3) ELSE submitted_at END,proposer_member_version=CASE"
            + " WHEN ?='submitted' THEN ? ELSE proposer_member_version"
            + " END,last_reason=?,published_asset_id=?,published_version_id=?,reviewer_id=? WHERE"
            + " proposal_id=? AND revision=?",
        json.writeValueAsString(c),
        json.writeValueAsString(report),
        status,
        status,
        status,
        memberVersion(p.workspaceId(), p.proposerId()),
        note,
        empty(asset),
        empty(version),
        empty(reviewer),
        p.proposalId(),
        p.revision());
    if (event) event(p.proposalId(), actor, status, note, c, report);
  }

  private void event(
      String id,
      String actor,
      String kind,
      String note,
      TeamAssetProposalContent c,
      AssetScanReport report) {
    jdbc.update(
        "INSERT INTO"
            + " wb_team_asset_proposal_event(proposal_id,actor_id,kind,note,content,scan_report,occurred_at)"
            + " VALUES(?,?,?,?,?,?,NOW(3))",
        id,
        actor,
        kind,
        note,
        json.writeValueAsString(c),
        json.writeValueAsString(report));
  }

  public TeamAssetVersion publish(
      String ws, String actor, TeamAssetProposal p, AssetScanReport report, TeamAsset existing) {
    var c = p.content().candidate();
    String asset = existing == null ? UUID.randomUUID().toString() : existing.assetId(),
        version = UUID.randomUUID().toString();
    long number =
        jdbc.queryForObject(
            "SELECT COALESCE(MAX(number),0)+1 FROM wb_team_asset_version WHERE asset_id=?",
            Long.class,
            asset);
    long now = System.currentTimeMillis();
    jdbc.update(
        "INSERT INTO"
            + " wb_team_asset_version(version_id,asset_id,number,content,scan_report,content_digest,scope_kind,proposer_id,reviewer_id,proposal_id,published_at)"
            + " VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        version,
        asset,
        number,
        json.writeValueAsString(c),
        json.writeValueAsString(report),
        report.contentDigest(),
        c.scope().kind(),
        p.proposerId(),
        actor,
        p.proposalId(),
        Times.ofMs(now));
    for (var repo : c.scope().repositoryIds())
      jdbc.update(
          "INSERT INTO wb_team_asset_version_repository(version_id,repository_id) VALUES(?,?)",
          version,
          repo);
    if (existing == null)
      jdbc.update(
          "INSERT INTO"
              + " wb_team_asset_item(asset_id,workspace_id,asset_key,kind,title,current_version_id,revision,state,updated_at)"
              + " VALUES(?,?,?,?,?,?,1,'published',?)",
          asset,
          ws,
          c.key(),
          c.kind(),
          c.title(),
          version,
          Times.ofMs(now));
    else
      jdbc.update(
          "UPDATE wb_team_asset_item SET"
              + " title=?,current_version_id=?,revision=revision+1,state='published',withdrawn_by='',withdraw_reason='',updated_at=?"
              + " WHERE asset_id=?",
          c.title(),
          version,
          Times.ofMs(now),
          asset);
    return version(asset, version).orElseThrow();
  }

  public void withdraw(String id, String actor, String note) {
    jdbc.update(
        "UPDATE wb_team_asset_item SET"
            + " state='withdrawn',withdrawn_by=?,withdraw_reason=?,revision=revision+1,updated_at=NOW(3)"
            + " WHERE asset_id=?",
        actor,
        note,
        id);
  }
}
