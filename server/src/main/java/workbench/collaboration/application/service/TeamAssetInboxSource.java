package workbench.collaboration.application.service;

import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.*;
import javax.sql.DataSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import workbench.collaboration.application.port.InboxActionabilityChecker;
import workbench.collaboration.application.port.InboxItemSource;
import workbench.collaboration.interfaces.dto.InboxDtos.InboxItem;

/** 资产审核在既有收件箱中的现态投影；仅当前有效成员/管理员可见，不从通知历史推断权限。 */
@Component
public class TeamAssetInboxSource implements InboxItemSource, InboxActionabilityChecker {
  private final JdbcTemplate jdbc;

  public TeamAssetInboxSource(DataSource source) {
    jdbc = new JdbcTemplate(source);
  }

  public String sourceType() {
    return "team_asset_proposal";
  }

  public boolean supports(String event) {
    return event.equals("team_asset_proposal.updated");
  }

  public List<InboxItem> listForUser(String actor, InboxSourceQuery query) {
    var args = new ArrayList<Object>(List.of(actor));
    String where = "";
    if (query.workspaceIdFilter() != null) {
      where += " AND p.workspace_id=?";
      args.add(query.workspaceIdFilter());
    }
    if (query.bucket().equals("action_required")) where += " AND m.role=1 AND p.status='submitted'";
    else if (query.bucket().equals("sent")) {
      where += " AND p.proposer_id=? AND p.status='submitted'";
      args.add(actor);
    } else {
      where +=
          " AND (m.role=1 OR p.proposer_id=?) AND p.status IN ('returned','published','withdrawn')"
              + " AND p.updated_at>=?";
      args.add(actor);
      args.add(
          LocalDateTime.ofInstant(
              Instant.ofEpochMilli(query.nowMs() - 30L * 86400000), ZoneId.systemDefault()));
    }
    return jdbc.query(
        "SELECT"
            + " p.proposal_id,p.workspace_id,p.proposer_id,p.status,p.updated_at,JSON_UNQUOTE(JSON_EXTRACT(p.content,'$.candidate.title'))"
            + " title FROM wb_team_asset_proposal p JOIN wb_workspace_member m ON"
            + " m.workspace_id=p.workspace_id AND m.user_id=? AND m.status=1 JOIN wb_user u ON"
            + " u.user_id=m.user_id AND u.enabled=1 WHERE p.submitted_at IS NOT NULL"
            + where,
        (r, i) ->
            new InboxItem(
                "team_asset_proposal:" + r.getString("proposal_id"),
                sourceType(),
                "team_asset_review",
                query.bucket().equals("action_required") ? "urgent" : "normal",
                r.getString("workspace_id"),
                null,
                "",
                r.getString("proposal_id"),
                r.getString("title"),
                r.getString("status"),
                r.getString("proposer_id"),
                false,
                r.getObject("updated_at", LocalDateTime.class)
                    .atZone(ZoneId.systemDefault())
                    .toInstant()
                    .toEpochMilli()),
        args.toArray());
  }

  public boolean isStillActionable(
      String user, String ws, String project, String event, String id) {
    return supports(event)
        && jdbc.queryForObject(
                "SELECT COUNT(*) FROM wb_team_asset_proposal p JOIN wb_workspace_member m ON"
                    + " m.workspace_id=p.workspace_id AND m.user_id=? AND m.status=1 AND m.role=1"
                    + " JOIN wb_user u ON u.user_id=m.user_id AND u.enabled=1 WHERE"
                    + " p.workspace_id=? AND p.proposal_id=? AND p.status='submitted'",
                Long.class,
                user,
                ws,
                id)
            > 0;
  }
}
