package workbench.collaboration.infrastructure.persistence;

import java.util.function.Supplier;
import javax.sql.DataSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import tools.jackson.databind.json.JsonMapper;
import workbench.collaboration.interfaces.ApiProblem;

/** 团队操作的事务持久回执；调用方已完成现态授权并持有团队锁，保持知识原 action/指纹和响应。 */
@Repository
public class WorkspaceOperationRequests {
  private final JdbcTemplate jdbc;
  private final JsonMapper json = JsonMapper.builder().build();

  public WorkspaceOperationRequests(DataSource source) {
    jdbc = new JdbcTemplate(source);
  }

  /** 资格检查在回执之前进行，旧成功请求不能替已撤权身份重新取得内容。 */
  public String once(
      String workspace,
      String actor,
      String request,
      String action,
      Object input,
      Supplier<String> run) {
    String fingerprint =
        workbench.collaboration.infrastructure.contract.Digests.sha256Hex(
            json.writeValueAsString(input));
    var rows =
        jdbc.queryForList(
            "SELECT action,fingerprint,response FROM wb_workspace_operation_request WHERE"
                + " workspace_id=? AND actor_id=? AND request_id=?",
            workspace,
            actor,
            request);
    if (!rows.isEmpty()) {
      var row = rows.getFirst();
      if (!action.equals(row.get("action")) || !fingerprint.equals(row.get("fingerprint")))
        throw new ApiProblem(409, "IDEMPOTENCY_CONFLICT");
      return (String) row.get("response");
    }
    String response = run.get();
    jdbc.update(
        "INSERT INTO wb_workspace_operation_request"
            + " (workspace_id,actor_id,request_id,action,fingerprint,response) VALUES"
            + " (?,?,?,?,?,?)",
        workspace,
        actor,
        request,
        action,
        fingerprint,
        response);
    return response;
  }
}
