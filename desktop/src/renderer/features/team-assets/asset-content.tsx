/** 资产材料的安全阅读与明确风险说明；不把候选JSON当成产品页面，也不提供脚本执行入口。 */
import { useEffect, useState } from "react"
import type * as A from "@workbench/collaboration-client/types"
import { Markdown, CodeBlock } from "@workbench/workbench-ui/rendering"
import { GitDiffView } from "@workbench/workbench-ui/directory"

export const proposalStates: Record<string, string> = {
  draft: "草稿",
  submitted: "待审核",
  returned: "已退回",
  published: "已发布",
  withdrawn: "已撤回",
}
export const riskKey = (f: A.AssetFinding) => `${f.ruleId}@${f.location}:${f.line ?? ""}`
export function ScanReport({
  report,
  confirmed,
  onConfirm,
}: {
  report: A.AssetScanReport
  confirmed?: string[]
  onConfirm?(ids: string[]): void
}) {
  return (
    <section className="ta-scan" aria-label="静态检查结果">
      <strong>
        {report.verdict === "blocked"
          ? "检查未通过"
          : "已按规则集 v" + report.ruleSetVersion + " 静态检查"}
      </strong>
      <p className="ta-muted">静态规则仍需人工审核，不代表运行安全保证。</p>
      {!report.findings.length && <p>未命中当前规则。</p>}
      <ul>
        {report.findings.map((f, i) => (
          <li key={i} data-block={f.severity === "block"}>
            <div>
              <span
                className="hui-badge"
                data-tone={f.severity === "block" ? "danger" : "warn"}
                data-size="xs"
              >
                {f.severity === "block" ? "阻断" : "待人工确认"}
              </span>{" "}
              {f.message}
            </div>
            <small>
              {f.ruleId} · {f.location}
              {f.line ? ` · 第${f.line}行` : ""}
            </small>
            {onConfirm && f.severity === "review" && (
              <label className="ta-check">
                <input
                  type="checkbox"
                  checked={confirmed?.includes(riskKey(f)) ?? false}
                  onChange={(e) =>
                    onConfirm(
                      e.target.checked
                        ? [...new Set([...(confirmed ?? []), riskKey(f)])]
                        : (confirmed ?? []).filter((id) => id !== riskKey(f)),
                    )
                  }
                />
                已阅读并确认此项用途
              </label>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
export function AssetScope({
  scope,
  repositories,
  onChange,
}: {
  scope: A.KnowledgeScope
  repositories: A.RepositorySummary[]
  onChange?(scope: A.KnowledgeScope): void
}) {
  return onChange ? (
    <>
      <label>
        适用范围
        <select
          value={scope.kind}
          onChange={(e) =>
            onChange({ kind: e.target.value as A.KnowledgeScope["kind"], repositoryIds: [] })
          }
        >
          <option value="workspace">全团队</option>
          <option value="repositories">指定团队仓库</option>
        </select>
      </label>
      {scope.kind === "repositories" && (
        <fieldset className="ta-repositories">
          <legend>适用仓库</legend>
          {repositories
            .filter((r) => r.status === "active")
            .map((r) => (
              <label className="ta-check" key={r.repositoryId}>
                <input
                  type="checkbox"
                  checked={scope.repositoryIds.includes(r.repositoryId)}
                  onChange={(e) =>
                    onChange({
                      ...scope,
                      repositoryIds: e.target.checked
                        ? [...scope.repositoryIds, r.repositoryId].sort()
                        : scope.repositoryIds.filter((x) => x !== r.repositoryId),
                    })
                  }
                />
                {r.name}
              </label>
            ))}
          {!repositories.some((r) => r.status === "active") && (
            <p>团队尚无可用仓库，请先由管理员登记。</p>
          )}
        </fieldset>
      )}
    </>
  ) : (
    <span>
      {scope.kind === "workspace"
        ? "全团队"
        : scope.repositoryIds
            .map((id) => repositories.find((r) => r.repositoryId === id)?.name ?? "已归档仓库")
            .join("、")}
    </span>
  )
}
function mcpLines(m: A.TeamMcpTemplate) {
  return [
    `传输：${m.transport === "http" ? "HTTP" : "本机 stdio"}`,
    m.url ? `目标：${m.url}` : `预装入口：${m.executableLabel}`,
    ...m.args.map((a) => `参数：${a}`),
    ...m.headers.map(
      (h) =>
        `请求头 ${h.name}：${h.binding.kind === "localSecret" ? "本机凭据槽 " : "共享固定值 "}${h.binding.value}`,
    ),
    ...m.env.map(
      (e) =>
        `环境 ${e.name}：${e.binding.kind === "localSecret" ? "本机凭据槽 " : "共享固定值 "}${e.binding.value}`,
    ),
    ...m.secretSlots.map((s) => `槽 ${s.key}：${s.description}`),
  ].join("\n")
}
export function AssetContent({
  candidate,
  repositories,
}: {
  candidate: A.TeamAssetCandidate
  repositories: A.RepositorySummary[]
}) {
  const [path, setPath] = useState("SKILL.md")
  useEffect(() => setPath("SKILL.md"), [candidate])
  const file = candidate.skill?.files.find((f) => f.path === path)
  return (
    <section className="ta-content">
      <p>{candidate.description}</p>
      <p className="ta-muted">
        适用于 <AssetScope scope={candidate.scope} repositories={repositories} />
      </p>
      {candidate.kind === "skill" ? (
        <>
          <p className="ta-muted">
            通过 MCP 阅读 SKILL.md 与受限文本资源；不安装到 Agent 原生技能目录，不自动执行脚本。
          </p>
          <label>
            包内文件
            <select
              aria-label="阅读包内文件"
              value={path}
              onChange={(e) => setPath(e.target.value)}
            >
              {candidate.skill?.files.map((f) => (
                <option key={f.path}>{f.path}</option>
              ))}
            </select>
          </label>
          {file &&
            (file.path.endsWith(".md") ? (
              <Markdown text={file.text} />
            ) : (
              <CodeBlock code={file.text} language={file.path.split(".").at(-1)} />
            ))}
        </>
      ) : candidate.mcp ? (
        <>
          <p className="ta-muted">
            {candidate.mcp.transport === "stdio"
              ? "仅使用已预装的直接程序入口，不代为安装程序。"
              : "连接此目标可能向它提供工具调用资料，请确认团队用途。"}
          </p>
          <dl className="ta-template">
            {mcpLines(candidate.mcp)
              .split("\n")
              .map((line, i) => (
                <div key={i}>{line}</div>
              ))}
          </dl>
        </>
      ) : null}
      {candidate.declaredHosts.length > 0 && (
        <p className="ta-muted">声明的网络目标：{candidate.declaredHosts.join("、")}</p>
      )}
    </section>
  )
}
/** 逐文件/模板与固定发布基线比较，复用现有Diff组件；不把摘要变化当作用户已看过差异。 */
export function AssetDifference({
  before,
  after,
  repositories,
}: {
  before: A.TeamAssetCandidate | null
  after: A.TeamAssetCandidate
  repositories: A.RepositorySummary[]
}) {
  const diff = (a: string, b: string) => {
    const x = a.split("\n"),
      y = b.split("\n")
    return `--- 当前已发布\n+++ 此次提议\n@@ -1,${x.length} +1,${y.length} @@\n${x.map((s) => "-" + s).join("\n")}\n${y.map((s) => "+" + s).join("\n")}`
  }
  const metadata = (c: A.TeamAssetCandidate) =>
    [
      c.title,
      c.description,
      `适用：${c.scope.kind === "workspace" ? "全团队" : c.scope.repositoryIds.map((id) => repositories.find((r) => r.repositoryId === id)?.name ?? "已归档仓库").join("、")}`,
      `网络目标：${c.declaredHosts.join("、")}`,
    ].join("\n")
  const files =
    after.kind === "skill"
      ? [
          ...new Set([
            ...(before?.skill?.files.map((f) => f.path) ?? []),
            ...(after.skill?.files.map((f) => f.path) ?? []),
          ]),
        ]
      : []
  return (
    <div className="ta-difference">
      <p className="ta-muted">
        {before
          ? "比较当前固定基线与此次提议；范围和网络目标也须核对。"
          : "新增资产，以下为首次发布的完整材料。"}
      </p>
      {(!before || metadata(before) !== metadata(after)) && (
        <GitDiffView text={diff(before ? metadata(before) : "", metadata(after))} />
      )}
      {files.map((p) => {
        const a = before?.skill?.files.find((f) => f.path === p)?.text ?? "",
          b = after.skill?.files.find((f) => f.path === p)?.text ?? ""
        return a === b ? null : (
          <details key={p} open={p === "SKILL.md"}>
            <summary>
              {p} · {!a ? "新增" : !b ? "移除" : "修改"}
            </summary>
            <GitDiffView text={diff(a, b)} />
          </details>
        )
      })}
      {after.mcp && (
        <GitDiffView text={diff(before?.mcp ? mcpLines(before.mcp) : "", mcpLines(after.mcp))} />
      )}
    </div>
  )
}
