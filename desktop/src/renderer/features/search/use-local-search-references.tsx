/** 本人历史/MD 搜索引用复用原固定材料预览与目标选择器；只合并引用到最新草稿。 */
import { useEffect, useMemo, useState } from "react"
import { parseFixedReference, type CollaborationAppsHost, type LocalConversationRecord, type LocalConversationsHost } from "../../../shared/index.js"
import type { DesktopSearchHit, LocalMessageLocator, LocalSearchLocator } from "../../../shared/search-host.js"
import { localMaterial, readFixedMaterial } from "../collaboration/references/fixed-materials.js"
import { snapshotReferenceView, useConversationReferences, type ConversationSnapshot } from "../collaboration/references/conversation-references.js"
import type { SessionDraftTarget, SessionReferenceDraftResult } from "../session/contracts.js"

type MaterialRead = { readonly ok: true; readonly value: ConversationSnapshot } | { readonly ok: false; readonly message: string }

export function useLocalSearchReferences(options: {
  readonly accountId: string
  readonly host?: LocalConversationsHost
  readonly collaborationApps?: CollaborationAppsHost
  readonly selectedId: string | null
  readonly records: readonly LocalConversationRecord[]
  readonly draftIds: readonly string[]
  readonly onLocate: (conversationId: string) => void
  readonly onLocateLocal: (locator: LocalMessageLocator) => Promise<string | null>
  readonly onNotify: (message: string) => void
  readonly chooseDirectory: () => Promise<string | null>
  readonly apply: (referenceId: string, target: SessionDraftTarget, workspaceId: string | null) => Promise<SessionReferenceDraftResult>
  readonly remove: (referenceId: string) => void
  readonly replace: (referenceId: string, replacementId: string) => void
}) {
  const [source, setSource] = useState<{ locator?: LocalSearchLocator; workspaceId: string | null; token: number; originId: string | null; referenceId?: string } | null>(null)
  const selected = options.records.find(record => record.conversationId === options.selectedId)
  const materialKey = JSON.stringify([options.accountId, selected?.workspaceId, selected?.projectId, options.selectedId])
  const [materials, setMaterials] = useState<{ key: string; values: ReadonlyMap<string, MaterialRead> }>()
  const currentMaterials = materials?.key === materialKey ? materials.values : new Map<string, MaterialRead>()
  const workspaceId = source?.workspaceId ?? null
  const originRecord = options.records.find(record => record.conversationId === source?.originId)
  const scope = useMemo(() => ({ namespace: "desktop-search-reference", accountId: options.accountId,
    workspaceId: originRecord?.workspaceId ?? workspaceId ?? "__solo__", projectId: originRecord?.projectId ?? "__personal__", deviceId: options.accountId,
    conversationId: source?.originId ?? null, pageKey: String(source?.token ?? 0) }), [options.accountId, workspaceId, originRecord?.workspaceId, originRecord?.projectId, source?.token])
  const targets = options.records.filter(record => !workspaceId || record.workspaceId === workspaceId).map(record => ({ id: record.conversationId, title: record.title, directory: record.directoryPath }))
  /** 个人页同样按 canonical 标识读取三种固定材料，不把已有云端卡降级成本机专用卡。 */
  async function readMaterial(id: string, record = selected): Promise<MaterialRead> {
    if (parseFixedReference(id)?.kind === "local" && options.host) {
      const result = await options.host.readLocalReference(id)
      if (result.ok && result.value.locator.kind === "local_memory" && result.value.locator.workspaceId !== record?.workspaceId)
        return { ok: false, message: "请选择同一团队的本人目标会话。" }
      return result.ok ? { ok: true as const, value: localMaterial(result.value) } : { ok: false as const, message: result.error.message }
    }
    if (!options.collaborationApps || !record?.workspaceId) return { ok: false as const, message: "固定材料读取范围暂不可用。" }
    const result = await readFixedMaterial(options.collaborationApps, { namespace: "desktop-personal", accountId: options.accountId,
      workspaceId: record.workspaceId, projectId: record.projectId ?? "__personal__" }, id, () => "团队成员", options.host)
    return result.ok ? result : { ok: false as const, message: result.error.message }
  }
  const references = useConversationReferences(source ? scope : null, targets, {
    async readSnapshot(_scope, request) {
      if (!source) return { ok: false, message: "发起会话已变化。" }
      if (request.kind !== "preview") {
        const result = await readMaterial(request.referenceId, originRecord)
        setMaterials(previous => ({ key: materialKey, values: new Map(previous?.key === materialKey ? previous.values : []).set(request.referenceId, result) }))
        return result
      }
      if (!options.host || !source.locator) return { ok: false, message: "本机材料暂不可用。" }
      const result = await options.host.createLocalReference({ locator: source.locator, range: null })
      return result.ok ? { ok: true, value: localMaterial(result.value) } : { ok: false, message: result.error.message }
    },
    chooseDirectory: async () => ({ ok: true, value: await options.chooseDirectory() }),
    async applyDraft(_scope, change) {
      if (source?.originId !== options.selectedId) return { ok: false, message: "发起会话已变化，请重新选择引用。" }
      if (change.kind === "remove") { options.remove(change.referenceId); return options.selectedId ? { ok: true, value: { conversationId: options.selectedId, draftRevision: 0 } } : { ok: true, value: { conversationId: null, draftRevision: 0 } } }
      if (change.kind === "replace") {
        if (!options.selectedId) return { ok: false, message: "请先打开本人目标会话。" }
        options.replace(change.referenceId, change.snapshot.id)
        return { ok: true, value: { conversationId: options.selectedId, draftRevision: 0 } }
      }
      if (change.kind !== "add" || change.target.kind === "pending") return { ok: false, message: "请重新选择本人目标会话。" }
      return options.apply(change.snapshot.id, change.target, workspaceId)
    },
    async locateConversation(_scope, id) { options.onLocate(id); return { ok: true, value: null } },
  }, false, source?.originId ?? undefined)
  const idsKey = JSON.stringify(options.draftIds)
  useEffect(() => {
    let active = true
    for (const id of options.draftIds) {
      void readMaterial(id).then(result => {
        if (active) setMaterials(previous => ({ key: materialKey,
          values: new Map(previous?.key === materialKey ? previous.values : []).set(id, result) }))
      }).catch(() => {
        if (active) setMaterials(previous => ({ key: materialKey, values: new Map(previous?.key === materialKey ? previous.values : [])
          .set(id, { ok: false, message: "无法读取固定材料，请重试。" }) }))
      })
    }
    return () => { active = false }
  }, [options.host, options.collaborationApps, materialKey, idsKey])
  useEffect(() => {
    if (!source) return
    if (source.referenceId) references.previewFixed(source.referenceId)
    else if (source.locator) references.previewConversation(source.locator.kind === "local_message" ? source.locator.conversationId : "memory")
  }, [source?.token])
  return {
    dialog: references.dialog,
    quote(hit: DesktopSearchHit) {
      if (hit.locator.kind !== "local_message" && hit.locator.kind !== "local_memory") return
      setSource({ locator: hit.locator, workspaceId: hit.workspaceId, token: Date.now(), originId: options.selectedId })
    },
    onAction(id: string, action: "open" | "refresh" | "remove") {
      if (action === "remove") { options.remove(id); return }
      if (action === "refresh") { setSource({ workspaceId: selected?.workspaceId ?? null, referenceId: id, token: Date.now(), originId: options.selectedId }); return }
      void (async () => {
        if (parseFixedReference(id)?.kind === "local" && options.host) {
          const result = await options.host.readLocalReference(id)
          if (!result.ok) { options.onNotify(result.error.message); return }
          if (result.value.locator.kind === "local_message") {
            const message = await options.onLocateLocal(result.value.locator)
            if (message) options.onNotify(message)
          }
          return
        }
        const result = await readMaterial(id)
        if (result.ok && result.value.sourceConversationId) options.onLocate(result.value.sourceConversationId)
        else options.onNotify(result.ok ? "来源定位暂不可用。" : result.message)
      })().catch(() => options.onNotify("无法读取引用来源，请重试。"))
    },
    views: options.draftIds.map(id => {
      const material = currentMaterials.get(id)
      return material?.ok
        ? snapshotReferenceView(material.value, { enabled: true }, Boolean(material.value.sourceConversationId))
        : { id, sourceLabel: material ? "引用不可用" : "固定引用", rangeLabel: "", snapshotText: "",
            status: material ? "unavailable" as const : "loading" as const, message: material?.message ?? "正在读取固定材料。",
            actions: { open: { enabled: false }, refresh: { enabled: true }, remove: { enabled: true } } }
    }),
  }
}
