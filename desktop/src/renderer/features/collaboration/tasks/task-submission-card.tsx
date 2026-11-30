/** Task详情和Inbox共用固定交付卡；摘要随详情读取，快照/文件/历史版本均由用户主动打开。 */
import { useEffect, useRef, useState } from "react"
import type { TaskSubmission, TaskSubmissionSummary, TaskTransition } from "@workbench/collaboration-client/types"
import type { AttachmentHost } from "../../../../shared/attachments-host.js"
import type { CollaborationAppsHost } from "../../../../shared/desktop-hosts.js"
import { SharedAttachmentCard } from "../attachments/shared-attachments.js"

type Scope = { workspaceId: string; projectId: string; accountId: string }

export function TaskSubmissionCard({ host, attachments, scope, taskId, latest, transitions = [], ownerName }: {
  host: CollaborationAppsHost; attachments?: AttachmentHost; scope: Scope; taskId: string
  latest: TaskSubmission | null; transitions?: readonly TaskTransition[]; ownerName(id: string): string
}) {
  const [selected, setSelected] = useState<TaskSubmission | null>(null)
  const [history, setHistory] = useState<TaskSubmissionSummary[] | null>(null)
  const [next, setNext] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const active = useRef(true)
  const request = useRef(0)
  useEffect(() => { active.current = true; return () => { active.current = false; request.current++ } }, [])
  useEffect(() => { setSelected(null); setHistory(null); setNext(null) }, [latest?.submissionId])
  const shown = selected ?? latest

  async function loadHistory(after: number | null) {
    const id = ++request.current
    setBusy(true); setMessage("")
    try {
      const result = await host.listTaskSubmissions(scope.workspaceId, scope.projectId, taskId, after)
      if (!active.current || id !== request.current) return
      if (!result.ok) { setMessage(result.error.message); return }
      if (result.value.items.some(item => item.taskId !== taskId || item.projectId !== scope.projectId)) { setMessage("交付历史与当前任务不符。"); return }
      setHistory(rows => after === null ? result.value.items : [...(rows ?? []), ...result.value.items])
      setNext(result.value.nextAfterNumber)
    } catch { if (active.current) setMessage("交付历史暂不可用，请重试读取。") }
    finally { if (active.current && id === request.current) setBusy(false) }
  }
  async function openSubmission(submissionId: string) {
    const id = ++request.current
    setBusy(true); setMessage("")
    try {
      const result = await host.readTaskSubmission(scope.workspaceId, scope.projectId, taskId, submissionId)
      if (!active.current || id !== request.current) return
      if (!result.ok) { setMessage(result.error.message); return }
      if (result.value.taskId !== taskId || result.value.projectId !== scope.projectId || result.value.submissionId !== submissionId) { setMessage("交付版本与当前任务不符。"); return }
      setSelected(result.value)
    } catch { if (active.current) setMessage("该交付版本暂不可用，请重试。") }
    finally { if (active.current && id === request.current) setBusy(false) }
  }
  return <section className="project-task-detail-section task-submission-card" aria-label="交付内容">
    <div className="project-task-section-head">
      <h2>{shown ? `交付第${shown.submissionNumber}版` : "交付内容"}</h2>
      {selected && latest?.submissionId !== selected.submissionId && <button type="button" className="wb-button wb-button-quiet wb-button-small" onClick={() => setSelected(null)}>返回最新交付</button>}
      <button type="button" className="wb-button wb-button-quiet wb-button-small" disabled={busy} onClick={() => void loadHistory(null)}>完整交付历史</button>
    </div>
    {!shown ? <p className="project-task-empty">尚无结构化交付。历史待验收任务需先附理由退回补齐。</p> : <>
      <p className="shared-attachment-muted">{ownerName(shown.submittedByUserId)} · {new Date(shown.submittedAtMs).toLocaleString()} · 提交时任务 v{shown.taskVersion}</p>
      <p className="project-task-text">{shown.delivery.summary}</p>
      {shown.delivery.repositories.map((repository, index) => <div className="task-delivery-repository" key={index}>
        <button type="button" className="wb-button wb-button-quiet wb-button-small" onClick={() => void window.workbench.openExternal(repository.repositoryUrl)}>{repository.repositoryUrl}</button>
        {repository.branch && <p>分支：{repository.branch}</p>}
        {repository.commitSha && <p>提交：<code>{repository.commitSha}</code></p>}
        {repository.pullRequestUrl && <button type="button" className="wb-button wb-button-quiet wb-button-small" onClick={() => void window.workbench.openExternal(repository.pullRequestUrl!)}>打开 PR</button>}
      </div>)}
      {shown.delivery.snapshotIds.map(id => <SubmissionSnapshot key={id} host={host} scope={scope} id={id} />)}
      {shown.attachments.map(attachment => attachments
        ? <SharedAttachmentCard key={attachment.attachmentId} host={attachments} scope={scope} attachment={attachment} />
        : <p key={attachment.attachmentId}>{attachment.name} · {attachment.sizeBytes}字节（附件宿主未接入）</p>)}
      {transitions.filter(change => change.submissionId === shown.submissionId && change.note).map(change => <p key={change.version} className="project-task-text">
        {change.toStatus === "todo" ? "退回理由" : "处理说明"} · {ownerName(change.actorId)}：{change.note}
      </p>)}
    </>}
    {message && <p role="alert">{message}</p>}
    {history && <ol className="task-submission-history">
      {history.map(item => <li key={item.submissionId}><button type="button" className="wb-button wb-button-quiet" disabled={busy}
        aria-pressed={shown?.submissionId === item.submissionId} onClick={() => void openSubmission(item.submissionId)}>
        第{item.submissionNumber}版 · {ownerName(item.submittedByUserId)} · {new Date(item.submittedAtMs).toLocaleString()}
        <span>{item.summary}</span>
      </button></li>)}
      {!history.length && <li>尚无历史交付。</li>}
      {next !== null && <li><button type="button" className="wb-button wb-button-quiet wb-button-small" disabled={busy} onClick={() => void loadHistory(next)}>读取更多交付</button></li>}
    </ol>}
  </section>
}

function SubmissionSnapshot({ host, scope, id }: { host: CollaborationAppsHost; scope: Scope; id: string }) {
  const [text, setText] = useState<string | null>(null)
  const [message, setMessage] = useState("")
  const active = useRef(true)
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  return <details className="project-task-material" onToggle={event => {
    if (!event.currentTarget.open || text !== null) return
    setMessage("正在读取固定快照…")
    void host.readSnapshot(scope.workspaceId, scope.projectId, id).then(result => {
      if (!active.current) return
      if (result.ok) { setText(result.value.text); setMessage("") }
      else setMessage(result.error.message)
    }).catch(() => { if (active.current) setMessage("快照暂不可用，请重新打开。") })
  }}><summary>查看固定会话材料</summary><div className="project-task-material-body"><pre>{text ?? message}</pre></div></details>
}
