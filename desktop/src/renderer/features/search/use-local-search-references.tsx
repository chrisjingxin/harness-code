/** 本人历史/MD 搜索引用复用原固定材料预览与目标选择器；只合并引用到最新草稿。 */
import { useEffect, useMemo, useState } from "react"
import type { LocalConversationRecord, LocalConversationsHost } from "../../../shared/index.js"
import type { DesktopSearchHit, LocalSearchLocator } from "../../../shared/search-host.js"
import { localMaterial } from "../collaboration/references/fixed-materials.js"
import { snapshotReferenceView, useConversationReferences, type ConversationSnapshot } from "../collaboration/references/conversation-references.js"
import type { SessionDraftTarget, SessionReferenceDraftResult } from "../session/contracts.js"

export function useLocalSearchReferences(options: {
  readonly accountId: string
  readonly host?: LocalConversationsHost
  readonly selectedId: string | null
  readonly records: readonly LocalConversationRecord[]
  readonly draftIds: readonly string[]
  readonly onLocate: (conversationId: string) => void
  readonly chooseDirectory: () => Promise<string | null>
  readonly apply: (referenceId: string, target: SessionDraftTarget, workspaceId: string | null) => Promise<SessionReferenceDraftResult>
  readonly remove: (referenceId: string) => void
}) {
  const [source, setSource] = useState<{ locator: LocalSearchLocator; token: number; originId: string | null; referenceId?: string } | null>(null)
  const [materials, setMaterials] = useState<ReadonlyMap<string, ConversationSnapshot>>(new Map())
  const workspaceId = source?.locator.kind === "local_memory" ? source.locator.workspaceId : null
  const scope = useMemo(() => ({ namespace: "desktop-search-reference", accountId: options.accountId,
    workspaceId: workspaceId ?? "__solo__", projectId: "__personal__", deviceId: options.accountId,
    conversationId: source?.originId ?? null, pageKey: String(source?.token ?? 0) }), [options.accountId, workspaceId, source?.token])
  const targets = options.records.filter(record => !workspaceId || record.workspaceId === workspaceId).map(record => ({ id: record.conversationId, title: record.title, directory: record.directoryPath }))
  const references = useConversationReferences(source ? scope : null, targets, {
    async readSnapshot(_scope, request) {
      if (!options.host || !source) return { ok: false, message: "本机材料暂不可用。" }
      const result = request.kind === "preview"
        ? await options.host.createLocalReference({ locator: source.locator, range: null })
        : await options.host.readLocalReference(request.referenceId)
      if (!result.ok) return { ok: false, message: result.error.message }
      const snapshot = localMaterial(result.value)
      setMaterials(previous => new Map(previous).set(snapshot.id, snapshot))
      return { ok: true, value: snapshot }
    },
    chooseDirectory: async () => ({ ok: true, value: await options.chooseDirectory() }),
    async applyDraft(_scope, change) {
      if (change.kind === "remove") { options.remove(change.referenceId); return options.selectedId ? { ok: true, value: { conversationId: options.selectedId, draftRevision: 0 } } : { ok: true, value: { conversationId: null, draftRevision: 0 } } }
      if (change.kind !== "add" || change.target.kind === "pending") return { ok: false, message: "请重新选择本人目标会话。" }
      return options.apply(change.snapshot.id, change.target, workspaceId)
    },
    async locateConversation(_scope, id) { options.onLocate(id); return { ok: true, value: null } },
  }, false, source?.originId ?? undefined)
  const idsKey = JSON.stringify(options.draftIds)
  useEffect(() => {
    let active = true
    for (const id of options.draftIds.filter(id => id.startsWith("local:"))) {
      void options.host?.readLocalReference(id).then(result => {
        if (active && result.ok) setMaterials(previous => new Map(previous).set(id, localMaterial(result.value)))
      }).catch(() => {})
    }
    return () => { active = false }
  }, [options.host, options.accountId, options.selectedId, idsKey])
  useEffect(() => {
    if (!source) return
    if (source.referenceId) references.previewFixed(source.referenceId)
    else references.previewConversation(source.locator.kind === "local_message" ? source.locator.conversationId : "memory")
  }, [source?.token])
  return {
    dialog: references.dialog,
    quote(hit: DesktopSearchHit) {
      if (hit.locator.kind !== "local_message" && hit.locator.kind !== "local_memory") return
      setSource({ locator: hit.locator, token: Date.now(), originId: options.selectedId })
    },
    onAction(id: string, action: "open" | "refresh" | "remove") {
      if (action === "remove") { options.remove(id); return }
      void options.host?.readLocalReference(id).then(result => {
        if (result.ok) setSource({ locator: result.value.locator, referenceId: id, token: Date.now(), originId: options.selectedId })
      })
    },
    views: options.draftIds.map(id => materials.get(id)).map((snapshot, index) => snapshot
      ? snapshotReferenceView(snapshot)
      : { id: options.draftIds[index]!, sourceLabel: "固定引用", rangeLabel: "", snapshotText: "", status: "unavailable" as const, message: "请重新打开引用预览以核对固定材料。", actions: { open: { enabled: false }, refresh: { enabled: false }, remove: { enabled: true } } }),
  }
}
