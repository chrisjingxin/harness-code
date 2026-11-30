/** 共享附件的用户主动入口：选择固定副本→明确确认→展示真实ready文件；打开/另存均按需读取。 */
import { useEffect, useRef, useState } from "react"
import type { AttachmentListResponse, AttachmentSummary } from "@workbench/collaboration-client/types"
import type { AttachmentChoice, AttachmentHost, AttachmentPreview, AttachmentTransferNotice } from "../../../../shared/attachments-host.js"
import "./attachments.css"

type Scope = { workspaceId: string; projectId: string; accountId: string }
type Choice = { choice: AttachmentChoice; notice?: AttachmentTransferNotice; running: boolean }
const sizeLabel = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`

/** 收起时不读取正文或列表；切换页面后取消本页上传，迟到回包不写入新范围。 */
export function SharedAttachments({ host, scope, sourceConversationId = null, writable, canManage = false }: {
  host: AttachmentHost; scope: Scope; sourceConversationId?: string | null; writable: boolean; canManage?: boolean
}) {
  const [opened, setOpened] = useState(false)
  const [page, setPage] = useState<AttachmentListResponse | null>(null)
  const [choices, setChoices] = useState<Choice[]>([])
  const [loading, setLoading] = useState(false)
  const [choosing, setChoosing] = useState(false)
  const [message, setMessage] = useState("")
  const active = useRef(true)
  const pending = useRef(new Set<string>())
  const revision = useRef(0)
  const { workspaceId, projectId, accountId } = scope

  useEffect(() => {
    active.current = true
    const unsubscribe = host.onNotice(notice => {
      if (!active.current || !pending.current.has(notice.operationId)) return
      setChoices(rows => rows.map(row => row.choice.selectionId === notice.operationId ? { ...row, notice } : row))
    })
    return () => {
      active.current = false; revision.current++; unsubscribe()
      for (const id of pending.current) void host.cancel(id)
    }
  }, [host])

  async function load(afterId?: string) {
    const request = ++revision.current
    setLoading(true)
    try {
      const result = await host.list(workspaceId, projectId, {
        ...(afterId ? { afterId } : {}), ...(sourceConversationId ? { sourceConversationId } : {}), limit: 20,
      })
      if (!active.current || request !== revision.current) return
      if (!result.ok) { setMessage(result.error.message); return }
      setPage(previous => ({ ...result.value, items: afterId ? [...(previous?.items ?? []), ...result.value.items] : result.value.items }))
      setMessage("")
    } catch { if (active.current) setMessage("附件列表暂不可用，请重试读取。") }
    finally { if (active.current && request === revision.current) setLoading(false) }
  }
  useEffect(() => { if (opened && !page) void load() }, [opened])

  async function choose() {
    setChoosing(true); setMessage("")
    try {
      const result = await host.chooseFiles(workspaceId, projectId, sourceConversationId)
      if (!active.current) { if (result.ok) for (const item of result.value) void host.cancel(item.selectionId); return }
      if (!result.ok) { setMessage(result.error.message); return }
      for (const item of result.value) pending.current.add(item.selectionId)
      setChoices(rows => [...rows, ...result.value.map(choice => ({ choice, running: false }))])
    } catch { if (active.current) setMessage("无法选择共享附件，请重试。") }
    finally { if (active.current) setChoosing(false) }
  }

  async function upload(item: Choice) {
    const id = item.choice.selectionId
    setChoices(rows => rows.map(row => row.choice.selectionId === id ? { ...row, running: true } : row))
    try {
      const result = await host.upload(workspaceId, projectId, id, id)
      if (!active.current || !pending.current.has(id)) return
      if (result.ok && result.value.state === "ready") {
        pending.current.delete(id)
        setChoices(rows => rows.filter(row => row.choice.selectionId !== id))
        await load()
        if (active.current) setMessage("附件已共享给当前项目成员。")
      } else if (!result.ok) setMessage(result.error.message)
    } catch { if (active.current) setMessage("无法确认上传结果，可重试同一文件。") }
    finally { if (active.current) setChoices(rows => rows.map(row => row.choice.selectionId === id ? { ...row, running: false } : row)) }
  }

  return <details className="shared-attachments" onToggle={event => setOpened(event.currentTarget.open)}>
    <summary>共享附件{page ? ` · ${page.items.length}${page.nextAfterId ? "+" : ""}` : ""}</summary>
    <div className="shared-attachments-body">
      <div className="shared-attachments-toolbar">
        {writable && <button type="button" className="wb-button wb-button-secondary wb-button-small" disabled={choosing} onClick={() => void choose()}>{choosing ? "正在选择…" : "选择共享附件"}</button>}
        <button type="button" className="wb-button wb-button-quiet wb-button-small" disabled={loading} onClick={() => void load()}>{loading ? "正在读取…" : "刷新附件"}</button>
        {page && <span className="shared-attachment-muted">已用 {sizeLabel(page.usage.usedBytes)} · 预占 {sizeLabel(page.usage.reservedBytes)} / {sizeLabel(page.usage.quotaBytes)}</span>}
      </div>
      {choices.length > 0 && <div className="shared-attachment-selections">
        <p>确认后将共享给当前项目成员。每个文件最多20 MiB。</p>
        {choices.map(item => <div key={item.choice.selectionId} className="shared-attachment-selection">
          <span>{item.choice.name} · {sizeLabel(item.choice.sizeBytes)}</span>
          <span role="status">{item.notice?.message ?? "尚未上传"}</span>
          {item.running && <progress max={item.choice.sizeBytes} value={item.notice?.transferredBytes ?? 0} aria-label={`${item.choice.name}上传进度`} />}
          <div className="shared-attachment-actions">
            <button type="button" className="wb-button wb-button-secondary wb-button-small" disabled={item.running} onClick={() => void upload(item)}>{item.notice?.phase === "failed" ? "重试上传" : "确认上传"}</button>
            <button type="button" className="wb-button wb-button-quiet wb-button-small" onClick={() => {
              pending.current.delete(item.choice.selectionId)
              void host.cancel(item.choice.selectionId)
              setChoices(rows => rows.filter(row => row.choice.selectionId !== item.choice.selectionId))
            }}>取消</button>
          </div>
        </div>)}
      </div>}
      {message && <p role="status">{message}</p>}
      {page?.items.map(item => <SharedAttachmentCard key={item.attachmentId} host={host} scope={scope} attachment={item}
        onRemoved={writable && (canManage || item.uploadedByUserId === accountId) ? () => { void load() } : undefined} />)}
      {page && !page.items.length && <p className="shared-attachment-muted">尚无已确认共享的附件。</p>}
      {page?.nextAfterId && <button type="button" className="wb-button wb-button-quiet wb-button-small" disabled={loading} onClick={() => void load(page.nextAfterId ?? undefined)}>读取更多附件</button>}
    </div>
  </details>
}

/** 任务交付与普通附件区共用只读卡；只有调用方明确授予删除动作时才显示入口。 */
export function SharedAttachmentCard({ host, scope, attachment, onRemoved }: {
  host: AttachmentHost; scope: Scope; attachment: AttachmentSummary; onRemoved?: () => void
}) {
  const [preview, setPreview] = useState<AttachmentPreview | null>(null)
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)
  const active = useRef(true)
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  async function action(kind: "preview" | "save" | "remove") {
    setBusy(true); setMessage("")
    try {
      if (kind === "preview") {
        const result = await host.preview(scope.workspaceId, scope.projectId, attachment.attachmentId)
        if (active.current) { if (result.ok) setPreview(result.value); else setMessage(result.error.message) }
      } else if (kind === "save") {
        const result = await host.save(scope.workspaceId, scope.projectId, attachment.attachmentId)
        if (active.current) setMessage(result.ok ? result.value.saved ? "已保存到所选位置。" : "已取消另存。" : result.error.message)
      } else {
        const result = await host.remove(scope.workspaceId, scope.projectId, attachment.attachmentId)
        if (active.current) { if (result.ok) onRemoved?.(); else setMessage(result.error.message) }
      }
    } catch { if (active.current) setMessage("附件操作暂时无法完成，请重试。") }
    finally { if (active.current) setBusy(false) }
  }
  return <article className="shared-attachment-card">
    <div><strong>{attachment.name}</strong><p className="shared-attachment-muted">{sizeLabel(attachment.sizeBytes)} · {attachment.contentType} · {attachment.uploadedByUserId === scope.accountId ? "本人上传" : "项目成员上传"}</p></div>
    <div className="shared-attachment-actions">
      <button type="button" className="wb-button wb-button-quiet wb-button-small" disabled={busy} onClick={() => void action("preview")}>打开</button>
      <button type="button" className="wb-button wb-button-quiet wb-button-small" disabled={busy} onClick={() => void action("save")}>另存为</button>
      {onRemoved && <button type="button" className="wb-button wb-button-quiet wb-button-small" disabled={busy} onClick={() => void action("remove")}>删除</button>}
    </div>
    {message && <p role="status">{message}</p>}
    {preview && <div className="shared-attachment-preview">
      <button type="button" className="wb-button wb-button-quiet wb-button-small" onClick={() => setPreview(null)}>关闭预览</button>
      {preview.kind === "text" ? <><pre>{preview.text}</pre>{preview.truncated && <p>仅预览前256 KiB；完整文件可另存为。</p>}</>
        : preview.kind === "image" ? <AttachmentImage preview={preview} name={attachment.name} />
          : <p>该格式仅支持另存为，不在应用内执行或解压。</p>}
    </div>}
  </article>
}

function AttachmentImage({ preview, name }: { preview: Extract<AttachmentPreview, { kind: "image" }>; name: string }) {
  const [url, setUrl] = useState("")
  useEffect(() => {
    const source = URL.createObjectURL(new Blob([new Uint8Array(preview.bytes).buffer], { type: preview.contentType }))
    setUrl(source)
    return () => URL.revokeObjectURL(source)
  }, [preview])
  return <img src={url || undefined} alt={name} />
}
