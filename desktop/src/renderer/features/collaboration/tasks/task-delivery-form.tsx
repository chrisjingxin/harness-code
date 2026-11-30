/** 用户主动填写和选材的交付表单；默认只交摘要/链接/已确认附件，只有明确选正文才等待固定范围确认。 */
import { useEffect, useRef, useState } from "react"
import type { AttachmentSummary, HistoryMessage, RepositorySummary, TaskDeliveryInput, TaskDeliveryRepository } from "@workbench/collaboration-client/types"
import type { AttachmentHost } from "../../../../shared/attachments-host.js"
import type { CollaborationAppsHost, TaskDeliveryPreparation, TaskDeliverySelection } from "../../../../shared/desktop-hosts.js"
import type { LocalConversationTurn } from "../../../../shared/local-conversations-host.js"
import type { ProjectConversationSummary } from "../../session/contracts.js"
import { TaskMaterialCard } from "./project-tasks.js"
import type { TaskMaterial } from "./project-tasks.js"
import "./task-delivery.css"

type RepositoryDraft = { repositoryId: string; repositoryUrl: string; branch: string; commitSha: string; pullRequestUrl: string }
const emptyRepository = (): RepositoryDraft => ({ repositoryId: "", repositoryUrl: "", branch: "", commitSha: "", pullRequestUrl: "" })
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
function webUrl(value: string): boolean {
  try { const u = new URL(value); return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password && value.length <= 2048 }
  catch { return false }
}

export function TaskDeliveryForm({ host, attachments, scope, taskId, version, snapshotIds, materials, conversations, onSubmit }: {
  host: CollaborationAppsHost; attachments?: AttachmentHost
  scope: { accountId: string; workspaceId: string; projectId: string }; taskId: string; version: number
  snapshotIds: readonly string[]; materials: readonly TaskMaterial[]; conversations: readonly ProjectConversationSummary[]
  onSubmit(delivery: TaskDeliveryInput, preparation: TaskDeliveryPreparation): Promise<boolean>
}) {
  const [summary, setSummary] = useState("")
  const [repositories, setRepositories] = useState<RepositoryDraft[]>([])
  const [projectRepositories, setProjectRepositories] = useState<RepositorySummary[]>([])
  const [kind, setKind] = useState<TaskDeliverySelection["kind"]>("none")
  const [sourceId, setSourceId] = useState("")
  const [from, setFrom] = useState("1")
  const [through, setThrough] = useState("")
  const [fixedIds, setFixedIds] = useState<string[]>([])
  const [cloudMessages, setCloudMessages] = useState<HistoryMessage[]>([])
  const [turns, setTurns] = useState<readonly LocalConversationTurn[]>([])
  const [turnIds, setTurnIds] = useState<string[]>([])
  const [loadingTurns, setLoadingTurns] = useState(false)
  const [files, setFiles] = useState<AttachmentSummary[]>([])
  const [filesAfter, setFilesAfter] = useState<string | null>(null)
  const [fileIds, setFileIds] = useState<string[]>([])
  const [loadingFiles, setLoadingFiles] = useState(false)
  const [prepared, setPrepared] = useState<{ signature: string; value: TaskDeliveryPreparation } | null>(null)
  const [preparing, setPreparing] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [message, setMessage] = useState("")
  const active = useRef(true)
  const request = useRef(0)
  const signature = JSON.stringify([version, summary, repositories, kind, sourceId, from, through, fixedIds, turnIds, fileIds])
  const latestSignature = useRef(signature)
  latestSignature.current = signature
  useEffect(() => { active.current = true; return () => { active.current = false; request.current++ } }, [])
  useEffect(() => {
    let current = true
    void window.organization.getProject(scope.workspaceId, scope.projectId).then(result => {
      if (current && result.ok) setProjectRepositories(result.value.repositories)
    }).catch(() => {})
    return () => { current = false }
  }, [scope.workspaceId, scope.projectId])
  useEffect(() => { setPrepared(null) }, [signature])
  const ready = prepared?.signature === signature && prepared.value.expectedVersion === version ? prepared.value : null

  async function loadTurns() {
    if (!sourceId || kind !== "completed_turns") return
    const selected = sourceId
    setLoadingTurns(true); setMessage("")
    try {
      const result = await window.localConversations.get(selected)
      if (!active.current || sourceId !== selected) return
      if (!result.ok) { setMessage(result.error.message); return }
      if (result.value.record.projectId !== scope.projectId || result.value.record.workspaceId !== scope.workspaceId) {
        setMessage("本机没有该Project的定稿记录，请改选已确认快照或云端范围。"); return
      }
      setTurns(result.value.turns.filter(turn => turn.status === "completed"))
    } catch { if (active.current) setMessage("无法读取本机成功轮，请改选已确认快照或云端范围。") }
    finally { if (active.current) setLoadingTurns(false) }
  }
  useEffect(() => { setTurns([]); setTurnIds([]); if (kind === "completed_turns") void loadTurns() }, [sourceId, kind])
  useEffect(() => {
    let current = true
    setCloudMessages([])
    if (kind !== "cloud_range" || !sourceId) return
    const source = conversations.find(c => c.conversationId === sourceId)
    if (!source || !source.syncedSequence) return
    void window.projectConversations.readHistory(scope.workspaceId, scope.projectId, sourceId, Math.max(0, source.syncedSequence - 20), 20).then(result => {
      if (current && result.ok) setCloudMessages(result.value.messages)
    }).catch(() => { if (current) setMessage("所选会话的消息预览暂不可用，请先在会话中主动读取。") })
    return () => { current = false }
  }, [sourceId, kind])

  async function loadFiles(after: string | null = null) {
    if (!attachments) return
    setLoadingFiles(true); setMessage("")
    try {
      const result = await attachments.list(scope.workspaceId, scope.projectId, { ...(after ? { afterId: after } : {}), limit: 20 })
      if (!active.current) return
      if (!result.ok) { setMessage(result.error.message); return }
      setFiles(rows => after ? [...rows, ...result.value.items] : result.value.items)
      setFilesAfter(result.value.nextAfterId)
    } catch { if (active.current) setMessage("无法读取已确认附件，请重试。") }
    finally { if (active.current) setLoadingFiles(false) }
  }

  function inputs(): { selection: TaskDeliverySelection; delivery: Omit<TaskDeliveryInput, "snapshotIds" | "conversationReceipt"> } {
    const text = summary.trim()
    if (!text || [...text].length > 4000 || new TextEncoder().encode(text).length > 8192) throw new Error("请填写1～4000字且不超过8 KiB的交付摘要。")
    const links: TaskDeliveryRepository[] = repositories.map(row => {
      if (!webUrl(row.repositoryUrl.trim()) || (row.pullRequestUrl.trim() && !webUrl(row.pullRequestUrl.trim()))) throw new Error("仓库和PR链接须为不含用户名/密码的HTTP(S)地址。")
      if (row.commitSha.trim() && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(row.commitSha.trim())) throw new Error("提交标识须为40或64位十六进制，也可留空。")
      if (row.branch.trim().length > 255) throw new Error("分支名最多255字。")
      return { repositoryId: row.repositoryId.trim() || null, repositoryUrl: row.repositoryUrl.trim(), branch: row.branch.trim() || null,
        commitSha: row.commitSha.trim().toLowerCase() || null, pullRequestUrl: row.pullRequestUrl.trim() || null }
    })
    let selection: TaskDeliverySelection = { kind: "none" }
    if (kind === "snapshots") {
      const ids = fixedIds
      if (ids.length > 10 || ids.some(id => !idPattern.test(id)) || new Set(ids).size !== ids.length) throw new Error("请选择最多10份不重复的固定材料。")
      selection = { kind, snapshotIds: ids }
    } else if (kind === "cloud_range") {
      if (!idPattern.test(sourceId) || !Number.isSafeInteger(Number(from)) || !Number.isSafeInteger(Number(through))
        || Number(from) < 1 || Number(through) < Number(from)) throw new Error("请明确选择来源会话和有效的起止序号。")
      selection = { kind, conversationId: sourceId, fromSequence: Number(from), throughSequence: Number(through) }
    } else if (kind === "completed_turns") {
      if (!idPattern.test(sourceId) || !turnIds.length || turnIds.length > 20) throw new Error("请从本人会话选择最多20个连续成功轮。")
      selection = { kind, conversationId: sourceId, turnIds }
    }
    if (fileIds.length > 10) throw new Error("一次交付最多选择10个已确认附件。")
    return { selection, delivery: { summary: text, repositories: links, attachmentIds: fileIds } }
  }

  async function prepare() {
    const id = ++request.current
    const fixedSignature = signature
    setPreparing(true); setMessage("")
    try {
      const input = inputs()
      const result = await host.prepareTaskDelivery(scope.workspaceId, scope.projectId, taskId, input.selection)
      if (!active.current || id !== request.current || latestSignature.current !== fixedSignature) return
      if (!result.ok) { setMessage(result.error.message); return }
      if (result.value.expectedVersion !== version) { setMessage("任务版本已变化，请刷新任务后重新准备。"); return }
      setPrepared({ signature: fixedSignature, value: result.value })
      setMessage("本次材料已确认，可以提交验收。之后的新对话不会扩展本次选择。")
    } catch (error) { if (active.current) setMessage(error instanceof Error ? error.message : "无法准备本次材料。") }
    finally { if (active.current && id === request.current) setPreparing(false) }
  }
  async function submit() {
    if (!ready) return
    setSubmitting(true)
    try {
      const input = inputs()
      const delivery = { ...input.delivery, snapshotIds: ready.snapshotIds, conversationReceipt: ready.conversationReceipt }
      if (new TextEncoder().encode(JSON.stringify(delivery)).length > 32 * 1024) throw new Error("交付内容超过32 KiB，请精简摘要或链接。")
      await onSubmit(delivery, ready)
    } catch (error) { if (active.current) setMessage(error instanceof Error ? error.message : "无法提交本次交付。") }
    finally { if (active.current) setSubmitting(false) }
  }
  function toggle(values: string[], id: string, checked: boolean, apply: (value: string[]) => void) { apply(checked ? [...values, id] : values.filter(value => value !== id)) }
  const disabled = preparing || submitting
  return <section className="task-delivery-form" aria-label="提交本次交付">
    <h3>提交本次交付</h3>
    <p className="shared-attachment-muted">默认提交摘要、链接与所选附件。会话来源只用于追溯，正文由你主动选择。</p>
    <fieldset className="project-task-fields" disabled={disabled}>
      <label>交付摘要（必填）<textarea value={summary} maxLength={4000} onChange={e => setSummary(e.target.value)} placeholder="说明完成了什么、如何查看和验收。" /></label>
      {repositories.map((row, index) => <div className="task-delivery-repository" key={index}>
        <label>项目仓库（可选）<select value={row.repositoryId} onChange={e => {
          const selected = projectRepositories.find(repo => repo.repositoryId === e.target.value)
          setRepositories(rows => rows.map((r, i) => i === index ? { ...r, repositoryId: selected?.repositoryId ?? "",
            ...(selected ? { repositoryUrl: webUrl(selected.remoteUrl) ? selected.remoteUrl : "", branch: selected.defaultBranch } : {}) } : r))
        }}><option value="">直接填写外部仓库链接</option>{projectRepositories.map(repo => <option key={repo.repositoryId} value={repo.repositoryId}>{repo.name}</option>)}</select></label>
        {([['repositoryUrl', '仓库网页链接'], ['branch', '分支（可选）'], ['commitSha', '提交标识（可选）'], ['pullRequestUrl', 'PR链接（可选）']] as const).map(([field, label]) => <label key={field}>{label}<input value={row[field]} onChange={e => setRepositories(rows => rows.map((r, i) => i === index ? { ...r, [field]: e.target.value } : r))} /></label>)}
        <button type="button" className="wb-button wb-button-quiet wb-button-small" onClick={() => setRepositories(rows => rows.filter((_, i) => i !== index))}>移除此仓库</button>
      </div>)}
      <button type="button" className="wb-button wb-button-quiet wb-button-small" disabled={repositories.length >= 10} onClick={() => setRepositories(rows => [...rows, emptyRepository()])}>添加仓库或PR链接</button>
      <label>会话正文<select value={kind} onChange={e => setKind(e.target.value as TaskDeliverySelection["kind"])}>
        <option value="none">不附正文</option><option value="snapshots">选择既有固定快照</option><option value="cloud_range">选择已确认云端范围</option><option value="completed_turns">选择本人本机成功轮</option>
      </select></label>
      {kind === "snapshots" && <>
        {snapshotIds.map((id, index) => {
          const material = materials.find(m => m.id === id)
          return <div key={id}><label className="task-delivery-check"><input type="checkbox" disabled={material?.status !== "ready"} checked={fixedIds.includes(id)} onChange={e => toggle(fixedIds, id, e.target.checked, setFixedIds)} />
            {material?.sourceLabel || `任务附带会话材料${index + 1}`} {material?.rangeLabel || ""}</label>{material && <TaskMaterialCard material={material} />}</div>
        })}
        {!snapshotIds.length && <p>本任务尚无附带会话快照。可改选会话消息范围，预览后固定为本次交付材料。</p>}
      </>}
      {(kind === "cloud_range" || kind === "completed_turns") && <label>来源会话<select value={sourceId} onChange={e => setSourceId(e.target.value)}><option value="">主动选择来源</option>
        {conversations.filter(c => kind === "cloud_range" || c.ownerUserId === scope.accountId).map(c => <option key={c.conversationId} value={c.conversationId}>{c.title || "未命名会话"}</option>)}
      </select></label>}
      {kind === "cloud_range" && <>
        <p>选择上方会话中已上传的消息范围，包含起点和终点。下方显示最近20条可读消息，可直接选为起点或终点；更早消息请先在会话中主动读取定位。</p>
        <div className="task-delivery-range"><label>起点消息（含）<input type="number" min="1" value={from} onChange={e => setFrom(e.target.value)} /></label><label>终点消息（含）<input type="number" min="1" value={through} onChange={e => setThrough(e.target.value)} /></label></div>
        <div className="task-delivery-turns">{cloudMessages.map(message => <div key={message.sequence}>
          <p>消息{message.sequence} · {message.type === "user" ? "用户" : message.type === "assistant" ? "助手" : "工具摘要"}：{visibleMessage(message.payload)}</p>
          <button type="button" className="wb-button wb-button-quiet wb-button-small" onClick={() => setFrom(String(message.sequence))}>从此条开始</button>
          <button type="button" className="wb-button wb-button-quiet wb-button-small" onClick={() => setThrough(String(message.sequence))}>到此条结束</button>
        </div>)}</div>
      </>}
      {kind === "completed_turns" && <div className="task-delivery-turns">
        <p>请选择连续成功轮，最多20轮；运行中、失败或停止的轮次不作为交付。</p>
        <button type="button" className="wb-button wb-button-quiet wb-button-small" disabled={!sourceId || loadingTurns} onClick={() => void loadTurns()}>{loadingTurns ? "正在读取…" : "刷新本机成功轮"}</button>
        {turns.map(turn => <label key={turn.turnId} className="task-delivery-check"><input type="checkbox" checked={turnIds.includes(turn.turnId)} onChange={e => toggle(turnIds, turn.turnId, e.target.checked, setTurnIds)} /><span>{new Date(turn.completedAtMs).toLocaleString()} · {turn.userText.slice(0, 100) || "附件输入"}</span></label>)}
        {sourceId && !loadingTurns && !turns.length && <p>暂无可选本机成功记录；可改选云端快照或范围。</p>}
      </div>}
      {attachments && <div className="task-delivery-files">
        <button type="button" className="wb-button wb-button-quiet wb-button-small" disabled={loadingFiles} onClick={() => void loadFiles()}>读取已共享附件</button>
        {files.map(file => <label key={file.attachmentId} className="task-delivery-check"><input type="checkbox" checked={fileIds.includes(file.attachmentId)} onChange={e => toggle(fileIds, file.attachmentId, e.target.checked, setFileIds)} />{file.name} · {file.sizeBytes}字节</label>)}
        {filesAfter && <button type="button" className="wb-button wb-button-quiet wb-button-small" disabled={loadingFiles} onClick={() => void loadFiles(filesAfter)}>读取更多附件</button>}
      </div>}
      <div className="project-task-action-row">
        <button type="button" className="wb-button wb-button-secondary" disabled={!summary.trim()} onClick={() => void prepare()}>准备本次材料</button>
        <button type="button" className="wb-button wb-button-primary" disabled={!ready} onClick={() => void submit()}>提交验收</button>
      </div>
    </fieldset>
    {preparing && <p role="status">正在确认本次所选材料…</p>}
    {message && <p role="status">{message}</p>}
  </section>
}

/** 消息载荷只作纯文本节选，不执行其中HTML或命令。 */
function visibleMessage(payload: string): string {
  try { const value = JSON.parse(payload); return String(value.text ?? value.summary ?? value.label ?? payload).slice(0, 180) }
  catch { return payload.slice(0, 180) }
}
