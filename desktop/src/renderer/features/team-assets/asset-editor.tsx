/** 团队资产具名编辑表单：Skill使用固定选择，MCP使用受控字段；提交前清楚展示共享材料/风险。 */
import { useEffect, useRef, useState } from "react"
import type * as A from "@workbench/collaboration-client/types"
import type {
  AssetProposalInput,
  SkillSelection,
  TeamAssetsHost,
} from "../../../shared/team-assets-host.js"
import { AssetContent, AssetScope, ScanReport } from "./asset-content.js"

type NamedRow = {
  name: string
  kind: "literal" | "localSecret"
  value: string
  description: string
}
const rows = (items: A.AssetNamedValue[], slots: A.AssetSecretSlot[]) =>
  items.map((x) => ({
    name: x.name,
    kind: x.binding.kind,
    value: x.binding.value,
    description: slots.find((s) => s.key === x.binding.value)?.description ?? "个人访问凭据",
  }))
const splitHosts = (s: string) => [
  ...new Set(
    s
      .split(/[\s,，]+/)
      .map((x) => x.toLowerCase())
      .filter(Boolean),
  ),
]
/** 相同操作/载荷重试复用请求号；修改输入后生成新号，避免丢回执重试重复发布。 */
export function useAssetRequestId() {
  const map = useRef(new Map<string, string>())
  return (payload: unknown) => {
    const key = JSON.stringify(payload)
    if (!map.current.has(key)) map.current.set(key, crypto.randomUUID())
    return map.current.get(key)!
  }
}
function NamedValues({
  name,
  items,
  onChange,
}: {
  name: string
  items: NamedRow[]
  onChange(x: NamedRow[]): void
}) {
  const update = (i: number, patch: Partial<NamedRow>) =>
    onChange(items.map((r, n) => (n === i ? { ...r, ...patch } : r)))
  return (
    <fieldset className="ta-named">
      <legend>{name}</legend>
      {items.map((row, i) => (
        <div className="ta-value-row" key={i}>
          <label>
            名称
            <input
              aria-label={`${name}名称${i + 1}`}
              value={row.name}
              onChange={(e) => {
                const v = e.target.value
                update(i, {
                  name: v,
                  ...(/authorization|cookie|password|passwd|secret|token|api[_-]?key/i.test(v)
                    ? {
                        kind: "localSecret",
                        value: row.kind === "localSecret" ? row.value : "TEAM_TOKEN",
                      }
                    : {}),
                })
              }}
            />
          </label>
          <label>
            值来源
            <select
              value={row.kind}
              disabled={/authorization|cookie|password|passwd|secret|token|api[_-]?key/i.test(
                row.name,
              )}
              onChange={(e) => update(i, { kind: e.target.value as NamedRow["kind"], value: "" })}
            >
              <option value="localSecret">本机凭据槽</option>
              <option value="literal">共享固定值</option>
            </select>
          </label>
          <label>
            {row.kind === "localSecret" ? "槽名（不是凭据值）" : "共享固定值（全员可见）"}
            <input
              aria-label={`${name}${row.kind === "localSecret" ? "槽名" : "固定值"}${i + 1}`}
              placeholder={row.kind === "localSecret" ? "TEAM_TOKEN" : "application/json"}
              value={row.value}
              onChange={(e) =>
                update(i, {
                  value:
                    row.kind === "localSecret"
                      ? e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "")
                      : e.target.value,
                })
              }
            />
          </label>
          {row.kind === "localSecret" && (
            <label>
              个人配置说明
              <input
                value={row.description}
                onChange={(e) => update(i, { description: e.target.value })}
              />
            </label>
          )}
          <button
            type="button"
            className="wb-button wb-button-soft wb-button-xs"
            onClick={() => onChange(items.filter((_, n) => n !== i))}
          >
            移除
          </button>
        </div>
      ))}
      <button
        type="button"
        className="wb-button wb-button-secondary wb-button-small"
        onClick={() =>
          onChange([
            ...items,
            {
              name: name === "请求头" ? "Authorization" : "TEAM_TOKEN",
              kind: "localSecret",
              value: "TEAM_TOKEN",
              description: "个人访问令牌",
            },
          ])
        }
      >
        添加{name}
      </button>
    </fieldset>
  )
}
export function AssetEditor({
  host,
  workspaceId,
  repositories,
  kind,
  initial,
  existing,
  isCurrent,
  onSaved,
  onClose,
}: {
  host: TeamAssetsHost
  workspaceId: string
  repositories: A.RepositorySummary[]
  kind: "skill" | "mcp"
  initial?: A.TeamAssetDetail
  existing?: A.TeamAssetProposalDetail
  /** 父页取消/切标签时当场失效，不等待卸载effect清理。 */
  isCurrent(): boolean
  onSaved(d: A.TeamAssetProposalDetail): void
  onClose(): void
}) {
  const initialCandidate = existing?.proposal.content.candidate ?? initial?.current.candidate
  const [title, setTitle] = useState(initialCandidate?.title ?? ""),
    [description, setDescription] = useState(initialCandidate?.description ?? ""),
    [key, setKey] = useState(initialCandidate?.key ?? ""),
    [scope, setScope] = useState<A.KnowledgeScope>(
      initialCandidate?.scope ?? { kind: "workspace", repositoryIds: [] },
    ),
    [hosts, setHosts] = useState(initialCandidate?.declaredHosts.join(", ") ?? "")
  const m = initialCandidate?.mcp
  const [transport, setTransport] = useState<"http" | "stdio">(m?.transport ?? "http"),
    [url, setUrl] = useState(m?.url ?? ""),
    [label, setLabel] = useState(m?.executableLabel ?? ""),
    [args, setArgs] = useState(m?.args.join("\n") ?? ""),
    [headers, setHeaders] = useState<NamedRow[]>(rows(m?.headers ?? [], m?.secretSlots ?? [])),
    [env, setEnv] = useState<NamedRow[]>(rows(m?.env ?? [], m?.secretSlots ?? []))
  const [selection, setSelection] = useState<SkillSelection | null>(null),
    [report, setReport] = useState<A.AssetScanReport | null>(existing?.proposal.scanReport ?? null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [share, setShare] = useState(false)
  const alive = useRef(true),
    lock = useRef(false),
    request = useAssetRequestId()
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const preview = selection
    ? {
        kind: "skill" as const,
        key: selection.key,
        title: title || selection.key,
        description: selection.description,
        scope,
        declaredHosts: splitHosts(hosts),
        skill: { files: selection.files, sha256: "" },
        mcp: null,
      }
    : initialCandidate
  async function choose() {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError("")
    try {
      const result = await host.chooseSkill(workspaceId, splitHosts(hosts))
      if (!alive.current || !isCurrent()) return
      if (!result.ok) {
        setError(result.error.message)
        setReport(result.error.scanReport ?? null)
      } else if (result.value) {
        setSelection(result.value)
        setKey(result.value.key)
        setTitle(title || result.value.key)
        setDescription(result.value.description)
        setReport(result.value.scanReport)
      }
    } catch {
      if (alive.current && isCurrent()) setError("无法完成原生选择，请重试。")
    } finally {
      lock.current = false
      if (alive.current) setBusy(false)
    }
  }
  async function save(submit: boolean) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError("")
    try {
      const rawRows = transport === "http" ? headers : env,
        slots = [
          ...new Map(
            rawRows
              .filter((r) => r.kind === "localSecret")
              .map((r) => [r.value, { key: r.value, description: r.description }]),
          ).values(),
        ]
      const template: A.TeamMcpTemplate = {
        transport,
        url: transport === "http" ? url : null,
        executableLabel: transport === "stdio" ? label : null,
        args: transport === "stdio" ? args.split("\n").filter(Boolean) : [],
        headers:
          transport === "http"
            ? headers.map((r) => ({ name: r.name, binding: { kind: r.kind, value: r.value } }))
            : [],
        env:
          transport === "stdio"
            ? env.map((r) => ({ name: r.name, binding: { kind: r.kind, value: r.value } }))
            : [],
        secretSlots: slots,
      }
      const common = {
        submit: existing ? false : submit,
        proposalId: existing?.proposal.proposalId ?? null,
        expectedRevision: existing?.proposal.revision ?? null,
        intent:
          existing?.proposal.content.intent ?? (initial ? ("update" as const) : ("new" as const)),
        targetAssetId: existing?.proposal.content.targetAssetId ?? initial?.item.assetId ?? null,
        baseVersionId:
          existing?.proposal.content.baseVersionId ?? initial?.item.currentVersionId ?? null,
        expectedAssetRevision:
          existing?.proposal.content.expectedAssetRevision ?? initial?.item.revision ?? null,
        title,
        description,
        scope,
        declaredHosts: splitHosts(hosts),
      }
      const values =
        kind === "skill"
          ? { ...common, kind: "skill" as const, selectionId: selection?.selectionId ?? null }
          : { ...common, kind: "mcp" as const, key, mcp: template }
      const input: AssetProposalInput = {
        ...values,
        requestId: request({ action: "save", values }),
      }
      let result = await host.saveProposal(workspaceId, input)
      if (!alive.current || !isCurrent()) return
      if (result.ok && existing && submit)
        result = await host.submit(workspaceId, result.value.proposal.proposalId, {
          expectedRevision: result.value.proposal.revision,
          confirmShare: true,
          requestId: request({
            action: "submit",
            id: result.value.proposal.proposalId,
            revision: result.value.proposal.revision,
          }),
        })
      if (!alive.current || !isCurrent()) return
      if (!result.ok) {
        setError(result.error.message)
        setReport(result.error.scanReport ?? null)
      } else onSaved(result.value)
    } catch {
      if (alive.current && isCurrent()) setError("提交结果未确认，可按原输入重试；不要重复新建提议。")
    } finally {
      lock.current = false
      if (alive.current) setBusy(false)
    }
  }
  const valid =
    title.trim() &&
    description.trim() &&
    (kind === "mcp"
      ? key.trim() && (transport === "http" ? url : label)
      : selection || initialCandidate?.skill) &&
    (scope.kind === "workspace" || scope.repositoryIds.length > 0)
  return (
    <section className="ta-editor">
      <div className="panel-head">
        <h2>
          {existing
            ? "修改退回的提议"
            : initial
              ? "提议更新版本"
              : kind === "skill"
                ? "提议团队 Skill"
                : "登记受控 MCP"}
        </h2>
        <button
          className="wb-button wb-button-soft wb-button-small"
          disabled={busy}
          onClick={onClose}
        >
          取消编辑
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <fieldset disabled={busy} className="ta-fields">
        <label>
          显示名称
          <input
            aria-label="资产显示名称"
            value={title}
            maxLength={80}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        {kind === "skill" ? (
          <>
            <p className="ta-muted">
              选择含 SKILL.md
              的文本技能文件夹。网络命令需先声明目标域名；符号链接、二进制和依赖目录不支持。
            </p>
            <button
              type="button"
              className="wb-button wb-button-secondary"
              onClick={() => void choose()}
            >
              选择 Skill 文件夹
            </button>
            {key && (
              <p>
                技能短名：{key} ·{" "}
                {selection
                  ? `${selection.files.length}个文件，${selection.sizeBytes}字节`
                  : "复用已保存的固定材料"}
              </p>
            )}
          </>
        ) : (
          <label>
            资产短名（团队内唯一）
            <input
              aria-label="资产短名"
              placeholder="例如 team-tickets"
              readOnly={Boolean(initialCandidate)}
              value={key}
              maxLength={64}
              onChange={(e) => setKey(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))}
            />
          </label>
        )}
        <label>
          用途说明
          <textarea
            aria-label="资产用途说明"
            value={description}
            readOnly={kind === "skill"}
            maxLength={500}
            rows={2}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        <AssetScope scope={scope} repositories={repositories} onChange={setScope} />
        <label>
          声明的网络目标域名
          <input
            placeholder="例如 mcp.example.internal，多个用逗号分隔"
            value={hosts}
            onChange={(e) => setHosts(e.target.value)}
          />
        </label>
        {kind === "mcp" && (
          <>
            <label>
              连接方式
              <select
                aria-label="MCP连接方式"
                value={transport}
                onChange={(e) => setTransport(e.target.value as typeof transport)}
              >
                <option value="http">HTTP · 团队受控端点</option>
                <option value="stdio">stdio · 本机预装程序</option>
              </select>
            </label>
            {transport === "http" ? (
              <>
                <label>
                  MCP 地址
                  <input
                    aria-label="MCP地址"
                    placeholder="https://tools.example.internal/mcp"
                    value={url}
                    onChange={(e) => {
                      setUrl(e.target.value)
                      try {
                        setHosts(new URL(e.target.value).hostname)
                      } catch {}
                    }}
                  />
                </label>
                <NamedValues name="请求头" items={headers} onChange={setHeaders} />
              </>
            ) : (
              <>
                <p className="ta-muted">
                  每位成员需自行安装并原生选择同名直接程序入口，不支持 shell、解释器或下载启动链。
                </p>
                <label>
                  预装程序名
                  <input
                    aria-label="预装程序名"
                    placeholder="company-tools"
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                  />
                </label>
                <label>
                  固定启动参数（每行一项）
                  <textarea value={args} rows={3} onChange={(e) => setArgs(e.target.value)} />
                </label>
                <NamedValues name="环境变量" items={env} onChange={setEnv} />
              </>
            )}
            <p className="ta-muted">
              个人凭据值在发布后由成员从本机 JSON 导入。此处只定义槽名和用途，不填写个人令牌。
            </p>
          </>
        )}
      </fieldset>
      {preview?.kind === "skill" && (
        <details>
          <summary>查看本次技能材料</summary>
          <AssetContent candidate={preview} repositories={repositories} />
        </details>
      )}
      {report && <ScanReport report={report} />}
      <label className="ta-check">
        <input
          type="checkbox"
          checked={share}
          disabled={busy}
          onChange={(e) => setShare(e.target.checked)}
        />
        我已核对材料，提交后将向当前团队管理员共享完整内容
      </label>
      <div className="ta-actions">
        <button
          className="wb-button wb-button-secondary"
          disabled={busy || !valid}
          onClick={() => void save(false)}
        >
          保存私人草稿
        </button>
        <button
          className="wb-button wb-button-primary"
          disabled={busy || !valid || !share}
          onClick={() => void save(true)}
        >
          {busy ? "正在处理…" : "提交审核"}
        </button>
      </div>
    </section>
  )
}
