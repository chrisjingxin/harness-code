import { IconBook, IconChecklist, IconMessages, IconUser } from "@tabler/icons-react"
import type { ConversationMentionGroup } from "@workbench/workbench-ui/conversation"
/**
 * 将项目简报、会话引用预览和本机草稿动作接到工作台。快照读取能力由装配方提供。
 * 仅在应用草稿后保留已确认的固定材料，个人记录只接收材料标识。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { KnowledgeSummary, TaskSummary } from "@workbench/collaboration-client/types"
import { knowledgeReferenceId, parseFixedReference, type CollaborationAppsHost, type LocalConversationsHost } from "../../../../shared/index.js"
import type { ConversationMentionCandidate, ConversationReferenceView, ConversationTimelineEntry } from "@workbench/workbench-ui/conversation"
import type { ConversationFileTarget, ConversationScope } from "@workbench/workbench-ui/contracts"
import type { ProjectNavigationScope } from "../../project-navigation/index.js"
import { decodeHistoryToTimelineEntries } from "../../session/index.js"
import { NEW_SESSION_DRAFT_ID } from "@workbench/workbench-ui/session"
import type {
  ProjectConversationSummary,
  SessionExternalHooks,
  SessionIntegrationApi,
  SessionPageController,
  SessionReferenceDraftChange,
} from "../../session/index.js"
import { snapshotReferenceView, useConversationReferences } from "./conversation-references.js"
import type { ConversationSnapshot, ReferenceActions, ReferenceScope } from "./conversation-references.js"
import { knowledgeMaterial, readFixedMaterial, snapshotMaterial } from "./fixed-materials.js"
import { readPages } from "../metadata.js"
import type { DesktopSearchHit, LocalMessageLocator } from "../../../../shared/search-host.js"

type Material = { readonly snapshot: ConversationSnapshot }
type Restored = { readonly snapshot: ConversationSnapshot } | { readonly message: string }
const EMPTY_MATERIALS: ReadonlyMap<string, Material> = new Map()

interface WorkbenchReferenceOptions {
  readonly scope: ProjectNavigationScope | null
  readonly selectedConversationId: string | null
  readonly preferredConversationId?: string | null
  readonly isNewSession?: boolean
  readonly pageController: SessionPageController
  readonly integration: SessionIntegrationApi
  readonly readSnapshot?: ReferenceActions["readSnapshot"]
  readonly host?: CollaborationAppsHost
  readonly localConversations?: LocalConversationsHost
  readonly members?: readonly { id: string; name: string }[]
  readonly tasks?: readonly TaskSummary[]
  readonly knowledge?: readonly KnowledgeSummary[]
  onChooseMember?(memberId: string): void
  onOpenTask?(taskId: string): void
  chooseDirectory(): Promise<string | null>
  locateConversation(conversation: ProjectConversationSummary): boolean
  locateLocalSource?(locator: LocalMessageLocator): Promise<string | null>
}

/** 快照能力缺失时，工作台沿用原有文件提及和只读页提示。 */
export function useWorkbenchReferences(options: WorkbenchReferenceOptions) {
  const { scope, selectedConversationId, preferredConversationId, isNewSession = false, pageController, integration, readSnapshot, host, chooseDirectory, locateConversation,
    members, tasks, knowledge, onChooseMember, onOpenTask, localConversations } = options
  const { currentUserId: localDeviceId, conversations, directories, resolveOwnerName } = pageController
  const sourceIsListed = selectedConversationId === null || conversations.some(item =>
    item.conversationId === selectedConversationId && item.projectId === scope?.projectId)
  // 切换看板/任务/知识/会话页时不重建引用范围，避免切页清掉已恢复的固定材料缓存并重复拉取。
  const referenceScope = useMemo((): ReferenceScope | null =>
    scope && sourceIsListed && (host || (localDeviceId && readSnapshot))
      ? { ...scope, deviceId: localDeviceId ?? "", conversationId: selectedConversationId }
      : null,
  [scope, localDeviceId, selectedConversationId, sourceIsListed, readSnapshot, host])

  const currentOrigin = useRef<ReferenceScope | null>(null)
  useLayoutEffect(() => {
    currentOrigin.current = referenceScope
    return () => { currentOrigin.current = null }
  }, [referenceScope])
  const materialKey = scope && localDeviceId && (host || readSnapshot)
    ? JSON.stringify([scope.namespace, scope.accountId, scope.workspaceId, scope.projectId, localDeviceId])
    : ""
  const restoredKey = referenceScope
    ? JSON.stringify([referenceScope.namespace, referenceScope.accountId, referenceScope.workspaceId, referenceScope.projectId, referenceScope.deviceId])
    : ""
  const [confirmed, setConfirmed] = useState<{ key: string; origin: ReferenceScope; materials: ReadonlyMap<string, Material> }>()
  const [restored, setRestored] = useState<{ key: string; materials: ReadonlyMap<string, Restored> }>()
  const [retryRevision, retryReads] = useState(0)
  const confirmedMaterials = confirmed?.key === materialKey ? confirmed.materials : EMPTY_MATERIALS
  const restoredMaterials = restoredKey && restored?.key === restoredKey ? restored.materials : undefined

  const selected = selectedConversationId && conversations.find(item => item.conversationId === selectedConversationId)
  const draftIds = isNewSession ? pageController.newDraft.referenceIds
    : selectedConversationId ? pageController.personalStates[selectedConversationId]?.draft.referenceIds ?? [] : []
  const executionView = selectedConversationId ? pageController.execution.getView?.(selectedConversationId) : undefined
  const acceptedEntries = executionView?.entries ?? []
  const history = selected ? pageController.syncStates[selected.conversationId]?.messages ?? [] : []
  const historyEntries = selected && history.length
    ? decodeHistoryToTimelineEntries(history, { userId: selected.ownerUserId, displayName: resolveOwnerName(selected.ownerUserId) }) : []
  const ids = [...new Set([
    ...draftIds,
    ...[...historyEntries, ...acceptedEntries].flatMap(entry => entry.kind === "message" ? entry.referenceIds ?? [] : []),
  ])]
  const restoreKey = JSON.stringify(ids)

  useLayoutEffect(() => {
    const failure = executionView?.referenceFailure
    if (!referenceScope || !restoredKey || !failure) return
    setRestored(previous => {
      const next = new Map(previous?.key === restoredKey ? previous.materials : [])
      next.set(failure.id, { message: failure.message })
      return { key: restoredKey, materials: next }
    })
  }, [referenceScope, restoredKey, executionView?.referenceFailure])

  useEffect(() => {
    if (!host || !referenceScope || !restoredKey || !ids.length) return
    let active = true
    const origin = referenceScope
    const key = restoredKey
    for (const id of ids) {
      if (restoredMaterials?.get(id) && "snapshot" in restoredMaterials.get(id)!) continue
      void readFixedMaterial(host, origin, id, resolveOwnerName, localConversations)
        .then(result => result.ok ? { snapshot: result.value } : { message: result.error.message })
        .catch(() => ({ message: "无法读取固定引用，请重试。" }))
        .then(value => {
          if (!active || currentOrigin.current !== origin) return
          setRestored(previous => {
            const next = new Map(previous?.key === key ? previous.materials : [])
            next.set(id, value)
            return { key, materials: next }
          })
        })
    }
    return () => { active = false }
  }, [host, referenceScope, restoredKey, restoreKey, retryRevision])

  function fixedMaterial(id: string): ConversationSnapshot | undefined {
    const record = restoredMaterials?.get(id)
    return record ? ("snapshot" in record ? record.snapshot : undefined) : confirmedMaterials.get(id)?.snapshot
  }

  const targets = referenceScope ? integration.listMyLocalConversations(referenceScope).map(item => ({
    id: item.conversationId,
    title: item.title || "未命名会话",
    directory: directories[item.conversationId],
  })) : []

  function canRead(origin: ReferenceScope, conversationId: string | undefined): conversationId is string {
    return currentOrigin.current === origin
      && Boolean(conversationId && integration.listProjectConversations(origin).some(item => item.conversationId === conversationId))
  }

  function matchesComposer(source: ConversationScope, target: ConversationFileTarget): boolean {
    const origin = referenceScope
    return Boolean(origin && currentOrigin.current === origin
      && origin.namespace === source.namespace && origin.accountId === source.ownerId
      && origin.workspaceId === source.contextId
      && (isNewSession ? source.conversationId === NEW_SESSION_DRAFT_ID : origin.conversationId === source.conversationId)
      && origin.projectId === target.targetId && origin.deviceId === target.rootId)
  }

  const references = useConversationReferences(localDeviceId ? referenceScope : null, targets, {
    async readSnapshot(origin, request) {
      if (currentOrigin.current !== origin) return { ok: false, message: "发起范围已变化。" }
      if (host) {
        if (request.kind === "fixed") {
          const result = await readFixedMaterial(host, origin, request.referenceId, resolveOwnerName, localConversations)
          if (!result.ok) return { ok: false, message: result.error.message }
          return result.value.archived ? { ok: false, message: "知识条目已归档，无法新增引用。" } : result
        }
        if (request.kind === "refresh") {
          const reference = parseFixedReference(request.referenceId)
          if (reference?.kind === "local") {
            const result = await readFixedMaterial(host, origin, request.referenceId, resolveOwnerName, localConversations)
            return result.ok ? result : { ok: false, message: result.error.message }
          }
          if (reference?.kind === "knowledge") {
            const result = await host.readKnowledge(origin.workspaceId, reference.knowledgeId)
            if (!result.ok) return { ok: false, message: result.error.message }
            return result.value.item.archived
              ? { ok: false, message: "知识条目已归档。" }
              : { ok: true, value: knowledgeMaterial(result.value.current, resolveOwnerName) }
          }
        }
        const source = request.kind === "preview" ? request.conversationId : fixedMaterial(request.referenceId)?.sourceConversationId
        if (!canRead(origin, source)) return { ok: false, message: "该会话的引用暂不可用。" }
        const brief = integration.listProjectConversations(origin).find(item => item.conversationId === source)
        const range = request.kind === "preview" ? request.range : undefined
        const fallback = brief?.syncedSequence === 0 && brief.briefText.trim() ? { type: "brief" as const } : undefined
        const result = await host.createSnapshot(origin.workspaceId, origin.projectId, {
          sourceConversationId: source,
          ...(range || fallback ? { range: range ?? fallback } : {}),
        })
        if (!canRead(origin, source)) return { ok: false, message: "该会话的引用暂不可用。" }
        return result.ok ? { ok: true, value: snapshotMaterial(result.value, resolveOwnerName) } : { ok: false, message: result.error.message }
      }
      const source = request.kind === "preview"
        ? request.conversationId : fixedMaterial(request.referenceId)?.sourceConversationId
      if (!readSnapshot || !canRead(origin, source)) return { ok: false, message: "该会话的引用暂不可用。" }
      const result = await readSnapshot(origin, request)
      if (!canRead(origin, source)) return { ok: false, message: "该会话的引用暂不可用。" }
      if (!result.ok) return result
      const known = fixedMaterial(result.value.id)
      if (known && known.sourceConversationId !== source) {
        return { ok: false, message: "快照标识与来源不匹配。" }
      }
      return { ok: true, value: known ?? { ...result.value, sourceConversationId: source } }
    },
    async chooseDirectory(origin) {
      if (currentOrigin.current !== origin) return { ok: false, message: "发起会话已变化。" }
      return { ok: true, value: await chooseDirectory() }
    },
    async applyDraft(origin, change) {
      if (currentOrigin.current !== origin) return { ok: false, message: "发起范围已变化。" }
      if (host && change.kind !== "remove") {
        const verified = await readFixedMaterial(host, origin, change.snapshot.id, resolveOwnerName, localConversations)
        if (currentOrigin.current !== origin) return { ok: false, message: "发起范围已变化。" }
        if (!verified.ok) return verified.error.code === "RESOURCE_NOT_FOUND"
          ? { ok: false, materialUnavailable: true, message: verified.error.message }
          : { ok: false, message: verified.error.message }
        if (verified.value.archived) return { ok: false, materialUnavailable: true, message: "知识条目已归档，无法新增引用。" }
      }
      if (isNewSession) {
        if (change.kind === "add" && change.target.kind !== "pending") return { ok: false, message: "请将引用加入当前新建草稿。" }
        const result = await integration.applyNewSessionReference(origin, change.kind === "add"
          ? { kind: "add", referenceIds: [change.snapshot.id], mention: change.mention }
          : change.kind === "replace" ? { kind: "replace", referenceId: change.referenceId, replacementId: change.snapshot.id } : change)
        if (result.ok && change.kind !== "remove" && currentOrigin.current === origin) {
          const snapshot = change.snapshot
          setConfirmed(previous => {
            const next = new Map(previous?.key === materialKey ? previous.materials : EMPTY_MATERIALS)
            next.set(snapshot.id, { snapshot })
            return { key: materialKey, origin, materials: next }
          })
        }
        return result.ok ? { ok: true, value: { ...result.value, conversationId: null } } : result
      }
      let draftChange: SessionReferenceDraftChange
      if (change.kind === "add") {
        const target = change.target
        if (target.kind === "pending") return { ok: false, message: "新建草稿入口已关闭。" }
        draftChange = { kind: "add", target, referenceIds: [change.snapshot.id], mention: change.mention }
      } else {
        draftChange = change.kind === "replace"
          ? { kind: "replace", referenceId: change.referenceId, replacementId: change.snapshot.id } : change
      }
      const result = await integration.applyReferenceDraft(origin, draftChange)
      if (result.ok && change.kind !== "remove" && currentOrigin.current === origin) {
        const snapshot = change.snapshot
        setConfirmed(previous => {
          const next = new Map(previous?.key === materialKey ? previous.materials : EMPTY_MATERIALS)
          next.set(snapshot.id, { snapshot })
          return { key: materialKey, origin, materials: next }
        })
      }
      return result
    },
    async locateConversation(origin, id) {
      const target = currentOrigin.current === origin
        ? integration.listMyLocalConversations(origin).find(item => item.conversationId === id)
        : undefined
      if (!target || !locateConversation(target)) return { ok: false, message: "无法打开目标会话，请重试定位。" }
      integration.revealReferenceDraft(origin, id)
      return { ok: true, value: null }
    },
    async openSource(origin, id) {
      if (parseFixedReference(id)?.kind === "local") {
        if (currentOrigin.current !== origin || !localConversations || !options.locateLocalSource) return { ok: false, message: "本机来源暂不可用。" }
        const result = await localConversations.readLocalReference(id)
        if (currentOrigin.current !== origin) return { ok: false, message: "发起范围已变化。" }
        if (!result.ok) return { ok: false, message: result.error.message }
        if (result.value.locator.kind !== "local_message") return { ok: false, message: "请从本机记忆入口查看该来源。" }
        const message = await options.locateLocalSource(result.value.locator)
        return message ? { ok: false, message } : { ok: true, value: null }
      }
      const source = fixedMaterial(id)?.sourceConversationId
      const conversation = currentOrigin.current === origin
        ? integration.listProjectConversations(origin).find(item => item.conversationId === source)
        : undefined
      return conversation && locateConversation(conversation)
        ? { ok: true, value: null }
        : { ok: false, message: "来源会话暂不可用。" }
    },
  }, Boolean(host), preferredConversationId, isNewSession)

  function resolveDirectTargetId(preferredId?: string | null): string | null {
    if (preferredId && targets.some(item => item.id === preferredId)) return preferredId
    if (targets.length === 1) return targets[0]!.id
    return null
  }

  function referenceView(id: string): ConversationReferenceView {
    const snapshot = fixedMaterial(id)
    if (snapshot) {
      const canOpen = parseFixedReference(id)?.kind === "local"
        ? Boolean(snapshot.sourceConversationId && localConversations && options.locateLocalSource)
        : conversations.some(item => item.conversationId === snapshot.sourceConversationId && item.projectId === scope?.projectId)
      return snapshotReferenceView(snapshot, { enabled: true }, canOpen)
    }
    const result = restoredMaterials?.get(id)
    const message = result && "message" in result ? result.message : undefined
    return {
      id, sourceLabel: message ? "引用不可用" : "正在读取引用", rangeLabel: "", snapshotText: "",
      status: message ? "unavailable" : "loading", message,
      actions: { open: { enabled: false }, refresh: { enabled: Boolean(message && host) }, remove: { enabled: true } },
    }
  }

  const mentionGroups: readonly ConversationMentionGroup[] = [
    { kind: "knowledge", label: "知识库", heading: "团队知识库", icon: <IconBook size={14} /> },
    { kind: "conversation", label: "会话", heading: "项目会话", icon: <IconMessages size={14} /> },
    { kind: "task", label: "任务", heading: "项目任务", icon: <IconChecklist size={14} /> },
    { kind: "member", label: "成员", heading: "项目成员", icon: <IconUser size={14} />, hideWhenEmpty: true },
  ]
  const hooks: SessionExternalHooks | undefined = referenceScope ? {
    mentionGroups,
    async onRequestMentionCandidates(source, target, query) {
      if (!matchesComposer(source, target)) return { status: "unavailable", items: [], message: "发起会话已变化。" }
      const prefix = /^(会话|成员|任务|知识库|知识)(?:[\s:：]*)/.exec(query)
      const group = prefix?.[1] === "知识库" ? "知识" : prefix?.[1]
      const search = query.slice(prefix?.[0].length ?? 0).toLocaleLowerCase()
      if (group === "知识" && !host && knowledge === undefined) {
        return { status: "unavailable", items: [], message: "团队知识暂不可用。" }
      }
      const items: (ConversationMentionCandidate & { kind: "knowledge" | "conversation" | "task" | "member" })[] = []
      if (!group || group === "知识") {
        let knowledgeList = knowledge
        if (knowledgeList === undefined && host) {
          knowledgeList = await readPages(
            afterId => host.listKnowledge(referenceScope.workspaceId, group === "知识" ? search : "", afterId),
            page => page.items,
            () => matchesComposer(source, target),
          )
        }
        items.push(...(knowledgeList ?? []).filter(item => !item.archived).map(item => ({
          kind: "knowledge" as const,
          id: knowledgeReferenceId({ knowledgeId: item.knowledgeId, versionId: item.currentVersionId }),
          title: item.title,
          detail: `${item.category} · v${item.version} · ${item.termKey}`,
        })))
      }
      if (!group || group === "会话") {
        items.push(...integration.listProjectConversations(referenceScope).map(item => ({
          kind: "conversation" as const,
          id: item.conversationId,
          title: item.title || "未命名会话",
          detail: `${resolveOwnerName(item.ownerUserId)} · #${item.conversationId.slice(-4)}`,
        })))
      }
      if (onChooseMember && (!group || group === "成员")) {
        items.push(...(members ?? []).map(item => ({ kind: "member" as const, id: item.id, title: item.name, detail: "" })))
      }
      if (onOpenTask && (!group || group === "任务")) {
        items.push(...(tasks ?? []).map(item => ({
          kind: "task" as const, id: item.taskId, title: item.title, detail: resolveOwnerName(item.assigneeId),
        })))
      }
      const categoryKeyword: Record<(typeof items)[number]["kind"], string> = {
        knowledge: "知识库", conversation: "会话", task: "任务", member: "成员",
      }
      return { status: "ready", items: items.filter(item =>
        !search
        || item.title.toLocaleLowerCase().includes(search)
        || item.detail.toLocaleLowerCase().includes(search)
        || categoryKeyword[item.kind].includes(search)) }
    },
    onSelectMentionCandidate(source, target, candidate, mention) {
      if (matchesComposer(source, target) && mention.conversationId === (isNewSession ? NEW_SESSION_DRAFT_ID : referenceScope.conversationId)) {
        if (candidate.kind === "conversation") references.previewConversation(candidate.id, mention)
        if (candidate.kind === "knowledge") {
          if (isNewSession) {
            references.previewFixed(candidate.id, mention)
          } else {
            const directId = referenceScope.conversationId && targets.some(item => item.id === referenceScope.conversationId)
              ? referenceScope.conversationId
              : resolveDirectTargetId(preferredConversationId)
            if (directId) references.addFixedToSession(candidate.id, directId, mention)
            else references.previewFixed(candidate.id, mention)
          }
        }
        if (candidate.kind === "member" && members?.some(member => member.id === candidate.id)) onChooseMember?.(candidate.id)
        if (candidate.kind === "task" && tasks?.some(task => task.taskId === candidate.id)) onOpenTask?.(candidate.id)
      }
    },
    onQuoteConversation: localDeviceId ? conversation => {
      if (currentOrigin.current === referenceScope && conversation.conversationId === referenceScope.conversationId) {
        references.previewConversation(conversation.conversationId)
      }
    } : undefined,
    onReferenceAction(source, id, action) {
      if (action === "refresh" && !fixedMaterial(id) && matchesComposer(source, { targetId: referenceScope.projectId, rootId: referenceScope.deviceId })) {
        retryReads(revision => revision + 1)
      } else references.onReferenceAction(source, id, action)
    },
    references: draftIds.map(referenceView),
    renderHistoryReferences(entries) {
      return entries.flatMap<ConversationTimelineEntry>(entry => {
        if (entry.kind !== "message" || !entry.referenceIds?.length) return [entry]
        return [entry, {
          kind: "extension", id: `${entry.id}:references`,
          content: <div className="wb-composer-references" aria-label="消息引用">
            {entry.referenceIds.map(id => {
              const view = referenceView(id)
              return <details className="wb-composer-reference" key={id}>
                <summary>{view.sourceLabel} {view.rangeLabel}</summary>
                <pre className="conversation-reference-text">{view.snapshotText || view.message}</pre>
              </details>
            })}
          </div>,
        }]
      })
    },
    composerExtra: references.notice ? <p role="alert">{references.notice}</p> : undefined,
  } : undefined

  return {
    hooks,
    dialog: references.dialog,
    canReference: Boolean(referenceScope && localDeviceId),
    /** 本机搜索仍使用当前 Project 的目标、草稿合并和固定预览，不切换到个人页面的另一份运行态。 */
    async previewLocalSearchHit(hit: DesktopSearchHit): Promise<string | null> {
      const origin = referenceScope
      if (!origin || !localConversations || (hit.locator.kind !== "local_message" && hit.locator.kind !== "local_memory")) return "当前引用入口暂不可用。"
      if (hit.workspaceId && hit.workspaceId !== origin.workspaceId) return "请选择同一团队的本人目标会话。"
      const result = await localConversations.createLocalReference({ locator: hit.locator, range: null })
      if (currentOrigin.current !== origin) return "发起范围已变化，请重新选择引用。"
      if (!result.ok) return result.error.message
      references.previewFixed(result.value.referenceId)
      return null
    },
    previewSearchMessage(conversationId: string, sequence: number | null) {
      references.previewConversation(conversationId, undefined, sequence === null ? { type: "brief" } : { type: "range", fromSequence: sequence, toSequence: sequence })
    },
    previewSearchHit(hit: import("../../../../shared/search-host.js").DesktopSearchHit) {
      if (hit.locator.kind === "knowledge") references.previewFixed(knowledgeReferenceId(hit.locator))
      else if (hit.locator.kind === "shared_message") references.previewConversation(hit.locator.conversationId, undefined,
        hit.locator.sequence === null ? { type: "brief" } : { type: "range", fromSequence: hit.locator.sequence, toSequence: hit.locator.sequence })
    },
    previewFixed(referenceId: string) {
      const directId = resolveDirectTargetId(preferredConversationId)
      if (directId) references.addFixedToSession(referenceId, directId)
      else references.previewFixed(referenceId)
    },
    draftMaterials: draftIds.flatMap(id => {
      const material = fixedMaterial(id)
      return material ? [material] : []
    }),
  }
}
