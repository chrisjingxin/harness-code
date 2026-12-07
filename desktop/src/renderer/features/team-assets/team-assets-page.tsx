/**
 * 正式团队资产中心：同页目录/提议/审核 → 真实服务确认 → 本人本机准备状态。
 * 各次读取按页面/选择代次隔离，role来自现态服务；不提供秘密输入、原始JSON编辑或虚构Agent连接状态。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type * as A from "@workbench/collaboration-client/types"
import type { TeamAssetsHost, ProjectUpdatesHost } from "../../../shared/index.js"
import { CodeBlock } from "@workbench/workbench-ui/rendering"
import { AssetContent, AssetDifference, proposalStates, ScanReport } from "./asset-content.js"
import { AssetEditor, useAssetRequestId } from "./asset-editor.js"
import { AssetDirectory, assetDirectoryKey, emptyAssetDirectory } from "./asset-directory.js"
import "./team-assets.css"

type Selection = { kind: "asset" | "proposal"; id: string }
type Editor = {
  kind: "skill" | "mcp"
  initial?: A.TeamAssetDetail
  existing?: A.TeamAssetProposalDetail
}
const value = async <T,>(p: Promise<A.CollaborationResult<T>>) => {
  const r = await p
  if (!r.ok) throw new Error(r.error.message)
  return r.value
}
const stamp = (n: number) => new Date(n).toLocaleString()
type Props = {
  host: TeamAssetsHost
  workspace: A.WorkspaceSummary
  accountId: string
  collaboration: A.CollaborationHost
  organization: import("../../../shared/index.js").OrganizationHost
  updates?: ProjectUpdatesHost
  reveal?: { proposalId: string; token: number } | null
}
/** 身份或团队更换即销毁整页选择/表单和读取实例，旧操作不能写入新账号页面。 */
export function TeamAssetsPage(props: Props) {
  return <TeamAssetsPageContent key={`${props.accountId}:${props.workspace.id}`} {...props} />
}
function TeamAssetsPageContent({ host, workspace, accountId, collaboration, organization, updates, reveal }: Props) {
  const w = workspace.id,
    [view, setView] = useState<"published" | "mine" | "review">("published"),
    [query, setQuery] = useState(""),
    [kind, setKind] = useState<"" | "skill" | "mcp">(""),
    [repository, setRepository] = useState("")
  const [repos, setRepos] = useState<A.RepositorySummary[]>([]),
    [members, setMembers] = useState<A.MemberSummary[]>([])
  const [selection, setSelection] = useState<Selection | null>(null),
    [detail, setDetail] = useState<A.TeamAssetDetail | null>(null),
    [version, setVersion] = useState<A.TeamAssetVersion | null>(null),
    [versions, setVersions] = useState<A.TeamAssetVersionSummary[]>([]),
    [versionsAfter, setVersionsAfter] = useState<string | null>(null),
    [proposal, setProposal] = useState<A.TeamAssetProposalDetail | null>(null),
    [base, setBase] = useState<A.TeamAssetCandidate | null>(null),
    [editor, setEditorState] = useState<Editor | null>(null)
  const [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [note, setNote] = useState(""),
    [confirmed, setConfirmed] = useState<string[]>([]),
    [refresh, setRefresh] = useState(0),
    [detailLoading, setDetailLoading] = useState(false),
    [loadedDetailTarget, setLoadedDetailTarget] = useState(""),
    [panel, setPanel] = useState<"content" | "difference" | "scan">("content")
  const detailTarget = JSON.stringify([selection?.kind, selection?.id, refresh])
  const editorRef = useRef(editor)
  const setEditor = (next: Editor | null) => {
    editorRef.current = next
    setEditorState(next)
  }
  const targetRef = useRef(detailTarget)
  targetRef.current = detailTarget
  const alive = useRef(true),
    detailKey = useRef(0),
    lock = useRef(false),
    request = useAssetRequestId()
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      detailKey.current++
    }
  }, [])
  const directory = useMemo(() => new AssetDirectory(host, collaboration), [host, collaboration])
  const directoryQuery = useMemo(() => ({
    accountId, workspaceId: w, view, q: query, kind, repository, revision: refresh,
  }), [accountId, w, view, query, kind, repository, refresh])
  const snapshot = useSyncExternalStore(directory.subscribe, directory.getSnapshot, directory.getSnapshot)
  // 在effect开始前也只能显示当前查询，避免切页首帧短暂显示旧列表或错误空态。
  const currentDirectory = snapshot.key === assetDirectoryKey(directoryQuery) ? snapshot : emptyAssetDirectory()
  const { assets, proposals, after, loading } = currentDirectory
  const locals = useMemo(() => currentDirectory.locals ?? [], [currentDirectory.locals])
  const localReady = currentDirectory.locals !== null
  const admin = currentDirectory.admin ?? workspace.role === "admin"
  const name = (id: string) => members.find((m) => m.user.id === id)?.user.userName ?? "团队成员"
  const reload = useCallback(() => {
    directory.invalidate()
    setRefresh((x) => x + 1)
  }, [directory])
  // 查询、成功写入和既有轻量事件共用首屏读取；cursor不参与effect依赖，不会因分页重读首屏。
  useEffect(() => {
    void directory.load(directoryQuery)
    return () => directory.cancel()
  }, [directory, directoryQuery])
  useEffect(() => {
    if (currentDirectory.redirect) {
      setView(currentDirectory.redirect)
      setSelection(null)
    }
  }, [currentDirectory.redirect])
  useEffect(() => {
    let active = true
    void Promise.all([organization.listRepositories(w), collaboration.listMembers(w)]).then(
      ([r, m]) => {
        if (!active) return
        if (r.ok) setRepos(r.value.repositories)
        if (m.ok) setMembers(m.value.members)
      },
    )
    return () => {
      active = false
    }
  }, [accountId, w, organization, collaboration, refresh])
  useEffect(() => {
    if (!updates) return
    const id = crypto.randomUUID()
    let active = true
    const stop = updates.onNotice((n) => {
      if (!active || n.subscriptionId !== id) return
      if (n.kind === "event") {
        void updates.acknowledge(id, n.event.id)
        if (n.event.type.startsWith("team_asset") || n.event.type === "workspace.member_changed")
          reload()
      }
    })
    void updates.subscribe(w, id).catch(() => {})
    return () => {
      active = false
      stop()
      void updates.unsubscribe(id)
    }
  }, [updates, accountId, w, reload])
  useEffect(() => {
    if (reveal) {
      setView("mine")
      setEditor(null)
      setSelection({ kind: "proposal", id: reveal.proposalId })
      setPanel("content")
    }
  }, [reveal?.token, reveal?.proposalId])
  useEffect(() => {
    const key = ++detailKey.current
    const current = () => alive.current && key === detailKey.current && targetRef.current === detailTarget
    setLoadedDetailTarget(detailTarget)
    setDetailLoading(Boolean(selection))
    setError("")
    setDetail(null)
    setVersion(null)
    setVersions([])
    setVersionsAfter(null)
    setProposal(null)
    setBase(null)
    setNote("")
    setConfirmed([])
    if (!selection) return
    void (async () => {
      try {
        if (selection.kind === "asset") {
          const d = await value(host.read(w, selection.id))
          if (!current()) return
          const v = await value(host.versions(w, selection.id, null))
          if (!current()) return
          setDetail(d)
          setVersion(d.current)
          setVersions(v.versions)
          setVersionsAfter(v.nextAfterId)
        } else {
          const p = await value(host.readProposal(w, selection.id, null))
          if (!current()) return
          setProposal(p)
          const c = p.proposal.content
          if (c.targetAssetId && c.baseVersionId) {
            const prior = await value(host.readVersion(w, c.targetAssetId, c.baseVersionId))
            if (current()) setBase(prior.candidate)
          }
        }
      } catch (e) {
        if (current())
          setError(e instanceof Error ? e.message : "材料读取失败。")
      } finally {
        if (current()) setDetailLoading(false)
      }
    })()
    return () => {
      detailKey.current++
    }
  }, [detailTarget, w, host])
  // 成员查看新固定版时，优先与本人仍订阅的版比较；否则与相邻上一版比较。
  useEffect(() => {
    if (loadedDetailTarget !== detailTarget || detailLoading || !detail || !version) return
    let active = true
    const target = detailTarget
    setBase(null)
    const local = locals.find((x) => x.assetId === detail.item.assetId)
    const prior =
      local && local.versionId !== version.versionId
        ? local.versionId
        : versions.find((v) => v.number === version.number - 1)?.versionId
    if (prior)
      void host.readVersion(w, detail.item.assetId, prior).then((r) => {
        if (active && targetRef.current === target && r.ok) setBase(r.value.candidate)
      })
    return () => {
      active = false
    }
  }, [loadedDetailTarget, detailTarget, detailLoading, detail?.item.assetId, version?.versionId, locals, versions, w, host])
  async function run(action: (current: () => boolean) => Promise<void>, refreshAfter = true) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError("")
    setNotice("")
    const target = detailTarget
    const current = () => alive.current && targetRef.current === target
    try {
      await action(current)
      if (alive.current && refreshAfter) reload()
    } catch (e) {
      if (current()) setError(e instanceof Error ? e.message : "操作未完成，可按原选择重试。")
    } finally {
      lock.current = false
      if (alive.current) setBusy(false)
    }
  }
  async function local(action: Parameters<TeamAssetsHost["localAction"]>[3]) {
    if (!detail || !version) return
    await run(async (current) => {
      const result = await value(
        host.localAction(w, detail.item.assetId, version.versionId, action),
      )
      if (current() && result) {
        directory.setLocal(result)
        setNotice(result.message)
      }
    })
  }
  async function review(decision: "approve" | "return") {
    if (!proposal) return
    await run(async (current) => {
      const p = proposal.proposal,
        scan = p.scanReport,
        body = {
          decision,
          expectedRevision: p.revision,
          baseVersionId: p.content.baseVersionId,
          expectedAssetRevision: p.content.expectedAssetRevision,
          ruleSetVersion: scan.ruleSetVersion,
          contentDigest: scan.contentDigest,
          confirmedRiskIds: confirmed,
          note,
        }
      const saved = await value(
        host.review(w, p.proposalId, {
          ...body,
          requestId: request({ action: "review", id: p.proposalId, body }),
        }),
      )
      if (current()) {
        setProposal(saved)
        setNotice(
          decision === "approve" ? "审核已通过并发布固定版本。" : "已退回提议，作者可修改后重提。",
        )
      }
    })
  }
  const selectedLocal = detail ? locals.find((x) => x.assetId === detail.item.assetId) : undefined
  const candidate = selection && loadedDetailTarget === detailTarget && !detailLoading
    ? proposal?.proposal.content.candidate ?? version?.candidate
    : undefined
  const listRows =
    view === "published"
      ? assets.map((a) => ({
          id: a.assetId,
          title: a.title,
          kind: a.kind,
          label:
            a.state === "withdrawn"
              ? "已下架"
              : !localReady
                ? "本机状态尚未确认"
                : locals.find((s) => s.assetId === a.assetId)?.state === "prepared"
                  ? "本机已准备"
                  : locals.some((s) => s.assetId === a.assetId)
                    ? "有本机选择"
                    : "未启用",
          updated: a.updatedAtMs,
        }))
      : proposals.map((p) => ({
          id: p.proposalId,
          title: p.title,
          kind: p.kind,
          label: proposalStates[p.status],
          updated: p.updatedAtMs,
        }))
  return (
    <section className="team-assets" aria-label="团队资产中心">
      <div className="panel ta-header">
        <div className="panel-head">
          <div>
            <h2>团队资产中心 · {workspace.name}</h2>
            <p className="ta-muted">
              团队审核后发布，成员自主选择。本机准备在此查看，实际使用沿会话工具步骤展示。
            </p>
          </div>
          <button
            className="wb-button wb-button-soft wb-button-small"
            disabled={busy}
            onClick={reload}
          >
            刷新资产
          </button>
        </div>
        <div className="ta-actions">
          <button
            className="wb-button wb-button-primary wb-button-small"
            disabled={busy}
            onClick={() => {
              setEditor({ kind: "skill" })
              setSelection(null)
            }}
          >
            提议 Skill
          </button>
          <button
            className="wb-button wb-button-secondary wb-button-small"
            disabled={busy}
            onClick={() => {
              setEditor({ kind: "mcp" })
              setSelection(null)
            }}
          >
            登记 MCP
          </button>
        </div>
      </div>
      {(error || currentDirectory.error) && (
        <p className="error ta-banner" role="alert">
          {error || currentDirectory.error}
        </p>
      )}
      {(notice || currentDirectory.notice) && (
        <p className="ta-banner" role="status">
          {notice || currentDirectory.notice}
        </p>
      )}
      <div className="ta-tabs" role="tablist" aria-label="资产目录视图">
        {(
          [
            ["published", "已发布"],
            ["mine", "我的提议"],
            ...(admin ? [["review", "待审核"]] : []),
          ] as Array<[typeof view, string]>
        ).map(([v, label]) => (
          <button
            role="tab"
            aria-selected={view === v}
            className={`wb-button wb-button-small ${view === v ? "wb-button-secondary" : "wb-button-soft"}`}
            key={v}
            disabled={busy}
            onClick={() => {
              setView(v)
              setSelection(null)
              setEditor(null)
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {view === "published" && (
        <div className="ta-filters">
          <label>
            搜索资产
            <input
              aria-label="搜索资产"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="名称或短名"
            />
          </label>
          <label>
            类型
            <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
              <option value="">全部</option>
              <option value="skill">Skill</option>
              <option value="mcp">MCP</option>
            </select>
          </label>
          <label>
            适用仓库
            <select value={repository} onChange={(e) => setRepository(e.target.value)}>
              <option value="">全部范围</option>
              {repos
                .filter((r) => r.status === "active")
                .map((r) => (
                  <option key={r.repositoryId} value={r.repositoryId}>
                    {r.name}
                  </option>
                ))}
            </select>
          </label>
        </div>
      )}
      <div className="ta-columns">
        <aside className="panel ta-list" aria-label="资产列表">
          {loading && (
            <p role="status" className="ta-muted">
              正在读取…
            </p>
          )}
          {!listRows.length && !loading && !currentDirectory.error && (
            <p className="ta-muted">
              {view === "review" ? "暂无待审提议。" : "暂无资产，可先提交一个提议。"}
            </p>
          )}
          {listRows.map((row) => (
            <button
              key={row.id}
              className={`ta-row${selection?.id === row.id ? " is-active" : ""}`}
              disabled={busy}
              onClick={() => {
                setEditor(null)
                setSelection({ kind: view === "published" ? "asset" : "proposal", id: row.id })
                setPanel("content")
              }}
            >
              <strong>{row.title}</strong>
              <span>
                {row.kind === "skill" ? "Skill" : "MCP"} · {row.label}
              </span>
              <small>{stamp(row.updated)}</small>
            </button>
          ))}
          {after && (
            <button
              className="wb-button wb-button-soft wb-button-small"
              disabled={loading || busy}
              onClick={() => void directory.load(directoryQuery, true)}
            >
              读取更多
            </button>
          )}
        </aside>
        <main className="panel ta-detail" aria-label="资产详情">
          {editor ? (
            <AssetEditor
              key={JSON.stringify([
                w,
                editor.kind,
                editor.existing?.proposal.proposalId,
                editor.initial?.item.assetId,
              ])}
              host={host}
              workspaceId={w}
              repositories={repos}
              {...editor}
              isCurrent={() => alive.current && editorRef.current === editor}
              onClose={() => setEditor(null)}
              onSaved={(d) => {
                if (!alive.current || editorRef.current !== editor) return
                setEditor(null)
                setSelection({ kind: "proposal", id: d.proposal.proposalId })
                setView("mine")
                setNotice(
                  d.proposal.status === "submitted" ? "已提交管理员审核。" : "私人草稿已保存。",
                )
                reload()
              }}
            />
          ) : candidate ? (
            <>
              <div className="panel-head">
                <h2>{candidate.title}</h2>
                <span className="hui-badge" data-tone="accent" data-size="xs">
                  {candidate.kind === "skill" ? "Skill" : "MCP"}
                  {version ? ` · v${version.number}` : ""}
                </span>
              </div>
              {version && detail && (
                <>
                  <p className="ta-muted">
                    提议：{name(version.proposerId)} · 审核：{name(version.reviewerId)} ·{" "}
                    {stamp(version.publishedAtMs)}
                  </p>
                  <label>
                    阅读固定版本
                    <select
                      disabled={busy}
                      value={version.versionId}
                      onChange={(e) =>
                        void run(async (current) => {
                          const v = await value(
                            host.readVersion(w, detail.item.assetId, e.target.value),
                          )
                          if (current()) setVersion(v)
                        }, false)
                      }
                    >
                      {versions.map((v) => (
                        <option key={v.versionId} value={v.versionId}>
                          v{v.number} · {stamp(v.publishedAtMs)}
                        </option>
                      ))}
                    </select>
                  </label>
                  {versionsAfter && (
                    <button
                      className="wb-button wb-button-soft wb-button-xs"
                      disabled={busy}
                      onClick={() =>
                        void run(async (current) => {
                          const next = await value(
                            host.versions(w, detail.item.assetId, versionsAfter),
                          )
                          if (current()) {
                            setVersions((prev) => [...prev, ...next.versions])
                            setVersionsAfter(next.nextAfterId)
                          }
                        }, false)
                      }
                    >
                      读取更早版本
                    </button>
                  )}
                </>
              )}
              {proposal && (
                <p className="ta-muted">
                  {proposalStates[proposal.proposal.status]} · 提议人{" "}
                  {name(proposal.proposal.proposerId)} · 第{proposal.proposal.revision}次修订
                </p>
              )}
              <div className="ta-tabs" role="tablist" aria-label="材料视图">
                {(
                  [
                    ["content", "材料"],
                    ["difference", "与基线差异"],
                    ["scan", "静态检查"],
                  ] as const
                ).map(([p, label]) => (
                  <button
                    key={p}
                    role="tab"
                    aria-selected={panel === p}
                    className={`wb-button wb-button-xs ${panel === p ? "wb-button-secondary" : "wb-button-soft"}`}
                    onClick={() => setPanel(p)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {panel === "content" ? (
                <AssetContent candidate={candidate} repositories={repos} />
              ) : panel === "difference" ? (
                <AssetDifference before={base} after={candidate} repositories={repos} />
              ) : (
                <ScanReport
                  report={proposal?.proposal.scanReport ?? version!.scanReport}
                  confirmed={confirmed}
                />
              )}
              {detail && version && (
                <section className="ta-local">
                  <h3>本人本机</h3>
                  <p role="status">
                    {!localReady ? "本机准备状态尚未确认。" : selectedLocal?.message ?? "尚未启用此资产。"}
                    {selectedLocal && selectedLocal.versionId !== version.versionId
                      ? "（当前阅读其他固定版本）"
                      : ""}
                  </p>
                  {selectedLocal?.hasUpdate && (
                    <p className="ta-muted">有新发布版本，可先查看差异，再主动更新。</p>
                  )}
                  <div className="ta-actions">
                    <button
                      className="wb-button wb-button-primary wb-button-small"
                      disabled={busy || !localReady || detail.item.state === "withdrawn"}
                      onClick={() => void local("enable")}
                    >
                      {selectedLocal?.versionId === version.versionId && selectedLocal.enabled
                        ? "重新检查本机准备"
                        : selectedLocal
                          ? `使用 v${version.number}`
                          : "订阅并准备本机"}
                    </button>
                    {selectedLocal && (
                      <button
                        className="wb-button wb-button-secondary wb-button-small"
                        disabled={
                          busy ||
                          !localReady ||
                          !selectedLocal.enabled ||
                          selectedLocal.versionId !== version.versionId
                        }
                        onClick={() => void local("disable")}
                      >
                        本机停用
                      </button>
                    )}
                  </div>
                  {candidate.mcp && (
                    <>
                      <p className="ta-muted">
                        个人凭据请在本机编辑
                        JSON，只填写下列槽名对应的值，再点“导入本机凭据”。页面不会接收个人令牌；文件不上传，源文件由本人管理。
                      </p>
                      {candidate.mcp.secretSlots.length > 0 && (
                        <>
                          <ul>
                            {candidate.mcp.secretSlots.map((s) => (
                              <li key={s.key}>
                                <code>{s.key}</code> · {s.description} ·{" "}
                                {selectedLocal?.versionId === version.versionId &&
                                selectedLocal.configuredSlots.includes(s.key)
                                  ? "已配置"
                                  : "缺失"}
                              </li>
                            ))}
                          </ul>
                          <CodeBlock
                            language="json"
                            code={JSON.stringify(
                              Object.fromEntries(
                                candidate.mcp.secretSlots.map((s) => [s.key, "<在本机填写>"]),
                              ),
                              null,
                              2,
                            )}
                          />
                          <div className="ta-actions">
                            <button
                              className="wb-button wb-button-secondary wb-button-small"
                              disabled={busy || !localReady || selectedLocal?.versionId !== version.versionId}
                              onClick={() => void local("import_credentials")}
                            >
                              导入本机凭据
                            </button>
                            <button
                              className="wb-button wb-button-soft wb-button-small"
                              disabled={
                                busy ||
                                !localReady ||
                                selectedLocal?.versionId !== version.versionId ||
                                !selectedLocal.configuredSlots.length
                              }
                              onClick={() => void local("clear_credentials")}
                            >
                              清除本机凭据
                            </button>
                          </div>
                        </>
                      )}
                      {candidate.mcp.transport === "stdio" && (
                        <div>
                          <p>
                            预装程序：{candidate.mcp.executableLabel} ·{" "}
                            {selectedLocal?.programConfirmed ? "入口已确认" : "入口待确认"}
                          </p>
                          <button
                            className="wb-button wb-button-secondary wb-button-small"
                            disabled={busy || !localReady || selectedLocal?.versionId !== version.versionId}
                            onClick={() => void local("choose_program")}
                          >
                            选择并确认预装程序
                          </button>
                        </div>
                      )}
                    </>
                  )}
                  <p className="ta-muted">
                    本机选择在下一轮生效；Skill读取和MCP调用见会话工具步骤，仅不可用等异常额外提示。运行中的会话不在本页热替换。
                  </p>
                </section>
              )}
              {detail && (
                <div className="ta-actions">
                  <button
                    className="wb-button wb-button-secondary wb-button-small"
                    disabled={busy}
                    onClick={() => setEditor({ kind: candidate.kind, initial: detail })}
                  >
                    提议更新版本
                  </button>
                  {admin && detail.item.state === "published" && (
                    <>
                      <label>
                        下架理由
                        <input
                          aria-label="资产下架理由"
                          value={note}
                          onChange={(e) => setNote(e.target.value)}
                        />
                      </label>
                      <button
                        className="wb-button wb-button-danger wb-button-small"
                        disabled={busy || !note.trim()}
                        onClick={() =>
                          void run(async (current) => {
                            await value(
                              host.withdraw(w, detail.item.assetId, {
                                expectedRevision: detail.item.revision,
                                note,
                                requestId: request({
                                  action: "withdraw",
                                  id: detail.item.assetId,
                                  revision: detail.item.revision,
                                  note,
                                }),
                              }),
                            )
                            if (current()) setNotice("已下架，后续不再提供此资产。")
                          })
                        }
                      >
                        下架资产
                      </button>
                    </>
                  )}
                </div>
              )}
              {proposal && (
                <>
                  <p className="ta-muted">
                    {proposal.proposal.lastReason && `处理说明：${proposal.proposal.lastReason}`}
                  </p>
                  {proposal.proposal.proposerId === accountId &&
                    ["draft", "returned"].includes(proposal.proposal.status) && (
                      <div className="ta-actions">
                        <button
                          className="wb-button wb-button-secondary wb-button-small"
                          disabled={busy}
                          onClick={() => setEditor({ kind: candidate.kind, existing: proposal })}
                        >
                          修改提议
                        </button>
                        <button
                          className="wb-button wb-button-primary wb-button-small"
                          disabled={busy}
                          onClick={() =>
                            void run(async (current) => {
                              const p = proposal.proposal
                              await value(
                                host.submit(w, p.proposalId, {
                                  expectedRevision: p.revision,
                                  confirmShare: true,
                                  requestId: request({
                                    action: "submit",
                                    id: p.proposalId,
                                    revision: p.revision,
                                  }),
                                }),
                              )
                              if (current()) setNotice("已明确提交给管理员审核。")
                            })
                          }
                        >
                          确认共享并提交审核
                        </button>
                      </div>
                    )}
                  {proposal.proposal.proposerId === accountId &&
                    ["draft", "returned", "submitted"].includes(proposal.proposal.status) && (
                      <button
                        className="wb-button wb-button-soft wb-button-small"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            const p = proposal.proposal
                            await value(
                              host.withdrawProposal(w, p.proposalId, {
                                expectedRevision: p.revision,
                                confirmShare: false,
                                requestId: request({
                                  action: "withdraw-proposal",
                                  id: p.proposalId,
                                  revision: p.revision,
                                }),
                              }),
                            )
                          })
                        }
                      >
                        撤回提议
                      </button>
                    )}
                  {admin && proposal.proposal.status === "submitted" && (
                    <section className="ta-review">
                      <h3>管理员审核</h3>
                      {!proposal.proposal.proposerActive && (
                        <p className="error">提议人资格已变化，不能批准。</p>
                      )}
                      <ScanReport
                        report={proposal.proposal.scanReport}
                        confirmed={confirmed}
                        onConfirm={setConfirmed}
                      />
                      <label>
                        审核说明 / 退回理由
                        <textarea
                          aria-label="审核说明"
                          rows={2}
                          value={note}
                          onChange={(e) => setNote(e.target.value)}
                        />
                      </label>
                      <div className="ta-actions">
                        <button
                          className="wb-button wb-button-primary wb-button-small"
                          disabled={
                            busy ||
                            !note.trim() ||
                            !proposal.proposal.proposerActive ||
                            proposal.proposal.scanReport.verdict !== "pass" ||
                            proposal.proposal.scanReport.findings.some(
                              (f) =>
                                f.severity === "review" &&
                                !confirmed.includes(`${f.ruleId}@${f.location}:${f.line ?? ""}`),
                            )
                          }
                          onClick={() => void review("approve")}
                        >
                          批准并发布
                        </button>
                        <button
                          className="wb-button wb-button-secondary wb-button-small"
                          disabled={busy || !note.trim()}
                          onClick={() => void review("return")}
                        >
                          退回修改
                        </button>
                      </div>
                    </section>
                  )}
                  <details>
                    <summary>提交与审核记录</summary>
                    {proposal.events.map((e) => (
                      <div key={e.eventId}>
                        <strong>{proposalStates[e.kind]}</strong> · {name(e.actorId)} ·{" "}
                        {stamp(e.occurredAtMs)}
                        <p>{e.note}</p>
                      </div>
                    ))}
                    {proposal.nextAfterId && (
                      <button
                        className="wb-button wb-button-soft wb-button-small"
                        onClick={() =>
                          void run(async (current) => {
                            const next = await value(
                              host.readProposal(
                                w,
                                proposal.proposal.proposalId,
                                proposal.nextAfterId,
                              ),
                            )
                            if (current()) setProposal({ ...next, events: [...proposal.events, ...next.events] })
                          }, false)
                        }
                      >
                        更多记录
                      </button>
                    )}
                  </details>
                </>
              )}
            </>
          ) : selection && (detailLoading || loadedDetailTarget !== detailTarget) ? (
            <p className="ta-muted" role="status">正在读取材料…</p>
          ) : (
            <p className="ta-muted">
              选择一项查看固定材料、审核记录和本机准备状态，也可提交新提议。
            </p>
          )}
        </main>
      </div>
    </section>
  )
}
