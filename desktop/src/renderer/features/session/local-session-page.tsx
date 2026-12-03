import { withKnowledgeToolFeedback } from "../collaboration/knowledge/knowledge-tool-feedback.js"
import { KnowledgeDraftButton } from "../knowledge-drafts/knowledge-draft-button.js"
/**
 * 本人本机会话页：只服务归属当前账号且在当前设备运行的会话。
 *
 * 1. 功能定义：中央复用 `@workbench/ui` 的 `ConversationView` 展示时间线、工具、交互表单与输入区；
 *    实时消费多代理列表、ACP 会话能力（模式/配置/斜杠命令/执行计划/上下文用量/回退提示）与文件分栏。
 * 2. 协作边界：调用 `contracts.ts` 的 `LocalSessionExecutionPort`、`local-execution-view.ts` 的投影与能力构造函数，
 *    以及 `elicitation-form.ts` 的通用表单映射器；不得直接调用 Node/Electron 或改动公共 `@workbench/ui`。
 */
import { useEffect, useRef, useState } from "react"
import type { ReactElement, ReactNode } from "react"
import {
  IconAlertTriangle,
  IconArrowsMaximize,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconFileText,
  IconLoader2,
  IconRotate2,
  IconX,
} from "@tabler/icons-react"
import {
  ConversationToolBlocks,
  ConversationView,
  MAX_DRAFT_ANNOTATIONS,
  Markdown,
  SelectionToolbar,
  applyLeadingSlashCommand,
  composeAnnotatedPrompt,
  inferImageMimeFromName,
  normalizeAnnotationSelectedText,
  normalizeAnnotationSourceLabel,
  preparePastedImage,
} from "../../../ui/index.js"
import { MAX_DRAFT_IMAGES, MAX_TOTAL_IMAGE_BYTES, isSteerText } from "../../../shared/index.js"
import type { CodeCheckpointReply, PersonalDraftImage } from "../../../shared/index.js"
import type {
  ConversationActions,
  ConversationComposerView,
  ConversationDraftAnnotation,
  ConversationDraftImage,
  ConversationPersonalChange,
  ConversationPersonalState,
  ConversationScope,
  ConversationSelectionAnnotation,
  ConversationTimelineEntry,
  RenderingActions,
} from "../../../ui/index.js"
import type { LocalSessionExecutionPort, ProjectConversationSummary, SessionExecutionScope, SessionExternalHooks } from "./contracts.js"
import { toConversationInteraction, toElicitationAnswer } from "./elicitation-form.js"
import { createImagePreviewCache } from "./image-preview-cache.js"
import { SessionCentralFilePanels } from "./session-center.js"
import type { SessionCentralFilesState } from "./session-center.js"
import {
  buildComposerCapabilities,
  describePermissionRequest,
  projectLocalExecution,
} from "./local-execution-view.js"
import { attachmentUnavailableReason } from "./use-local-execution.js"
import type { LocalDirectoryGitSummary } from "./use-local-directory.js"
import { resolveSessionFileReference } from "./session-file-reference.js"
import { buildDirectoryContextView, handleDirectoryContextAction } from "./session-model.js"
import { CheckpointRestoreDialog, TurnChangedFilesCard, TurnDiffPane } from "./code-checkpoint-panel.js"
import { matchTurnSpans } from "./turn-checkpoint-model.js"
import { PromptQueuePanel } from "./prompt-queue-panel.js"

export type LocalSessionPageProps = {
  readonly revealTarget?: import("../../../ui/conversation/types.js").ConversationRevealTarget | null
  readonly scope: ConversationScope
  /** 个人未发布或无团队会话传入真实可空执行作用域；缺省时回退到 UI 作用域与 conversation.projectId。 */
  readonly executionScope?: SessionExecutionScope
  /** 可选顶部会话元信息栏（团队上下文芯片、可见性芯片与发布/停止共享操作）。 */
  readonly headerBar?: ReactNode
  /** 项目共享资料区独立于聊天正文和输入附件，不自动发送给Agent。 */
  readonly attachmentsSlot?: ReactNode
  readonly visible: boolean
  readonly conversation: ProjectConversationSummary
  readonly directoryPath: string | null
  readonly recentDirectories?: readonly string[]
  readonly gitSummary?: LocalDirectoryGitSummary | null
  readonly entries: readonly ConversationTimelineEntry[]
  readonly contentRevision: number
  readonly personal: ConversationPersonalState
  readonly execution: LocalSessionExecutionPort
  readonly rendering: RenderingActions
  readonly hooks?: SessionExternalHooks
  readonly centralFiles?: SessionCentralFilesState
  readonly onChooseDirectory?: () => void
  readonly onSelectDirectory?: (directoryPath: string) => void
  readonly onChooseLocalFiles?: () => void
  readonly onChooseLocalDirectories?: () => void
  readonly onOpenChangesPanel?: () => void
  readonly onRefreshGitStatus?: () => void
  readonly onPersonalChange: (scope: ConversationScope, change: ConversationPersonalChange) => void
  readonly onCapabilitySelect?: ConversationActions["onCapabilitySelect"]
  readonly onRequestFileCandidates?: ConversationActions["onRequestFileCandidates"]
  readonly onOpenFile?: ConversationActions["onOpenFile"]
}

const PLAN_PRIORITY_LABEL = {
  high: "高",
  medium: "中",
  low: "低",
} as const

export function LocalSessionPage({
  scope,
  revealTarget,
  executionScope,
  headerBar,
  attachmentsSlot,
  visible,
  conversation,
  directoryPath,
  recentDirectories,
  gitSummary,
  entries,
  contentRevision,
  personal,
  execution,
  rendering,
  hooks,
  centralFiles,
  onPersonalChange,
  onChooseDirectory,
  onSelectDirectory,
  onChooseLocalFiles,
  onChooseLocalDirectories,
  onOpenChangesPanel,
  onRefreshGitStatus,
  onCapabilitySelect,
  onRequestFileCandidates,
  onOpenFile,
}: LocalSessionPageProps): ReactElement {
  const viewingFile = Boolean(centralFiles && centralFiles.activeCentral !== null)
  const [pvMax, setPvMax] = useState(false)
  const [planCollapsed, setPlanCollapsed] = useState(false)
  const [dismissedRestoreKey, setDismissedRestoreKey] = useState<string | null>(null)
  const [capabilityError, setCapabilityError] = useState<string | null>(null)
  const [confirmingDirectory, setConfirmingDirectory] = useState(false)
  const [expandedPlan, setExpandedPlan] = useState<{
    readonly title: string
    readonly subtitle?: string
    readonly markdown: string
  } | null>(null)
  const planBodyRef = useRef<HTMLDivElement | null>(null)
  const elicitationPlanRef = useRef<HTMLDivElement | null>(null)
  const expandedPlanBodyRef = useRef<HTMLDivElement | null>(null)
  const annotationsRef = useRef<readonly ConversationDraftAnnotation[]>(personal.draft.annotations ?? [])
  annotationsRef.current = personal.draft.annotations ?? []
  const draftImagesRef = useRef<readonly ConversationDraftImage[]>(personal.draft.images ?? [])
  draftImagesRef.current = personal.draft.images ?? []
  const [imageNotice, setImageNotice] = useState<string | null>(null)
  const imagePreviewCacheRef = useRef<ReturnType<typeof createImagePreviewCache> | null>(null)
  if (!imagePreviewCacheRef.current) imagePreviewCacheRef.current = createImagePreviewCache()
  const imagePreviewCache = imagePreviewCacheRef.current

  useEffect(() => () => {
    imagePreviewCache.revokeAll()
  }, [imagePreviewCache])

  const handleAddSelectionToChat = (selection: ConversationSelectionAnnotation) => {
    const normalized = normalizeAnnotationSelectedText(selection.selectedText)
    if (!normalized) return
    const current = annotationsRef.current
    if (current.length >= MAX_DRAFT_ANNOTATIONS) return
    const sourceLabel = normalizeAnnotationSourceLabel(selection.sourceLabel)
    const nextItem: ConversationDraftAnnotation = {
      id: crypto.randomUUID(),
      selectedText: normalized.text,
      ...(sourceLabel ? { sourceLabel } : {}),
    }
    const nextAnnotations = [...current, nextItem]
    annotationsRef.current = nextAnnotations
    onPersonalChange(scope, { kind: "draft-annotations", annotations: nextAnnotations })
  }

  const [checkpointHistory, setCheckpointHistory] = useState<Extract<CodeCheckpointReply, { kind: "history" }> | null>(null)
  const [activeTurnDiff, setActiveTurnDiff] = useState<{ readonly turnId: string; readonly path: string } | null>(null)
  const [restoreTurnId, setRestoreTurnId] = useState<string | null>(null)
  const [checkpointRefreshTick, setCheckpointRefreshTick] = useState(0)
  const prevActiveTurnIdRef = useRef<string | null>(null)
  const checkpointRequestSeq = useRef(0)
  const prevCentralFileRef = useRef<string | null>(centralFiles?.activeCentral ?? null)

  useEffect(() => {
    setCapabilityError(null)
    setImageNotice(null)
    setExpandedPlan(null)
  }, [conversation.conversationId])

  useEffect(() => {
    if (!expandedPlan) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      event.stopPropagation()
      setExpandedPlan(null)
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [expandedPlan])

  const availability = execution.getAvailability(conversation.conversationId)
  const directoryStatus = availability.directoryStatus
  const directoryNeedsAction = Boolean(directoryPath && (directoryStatus === "confirmation-required" || directoryStatus === "invalid" || directoryStatus === "unavailable"))
  const hasUnsupportedMaterial = Boolean(execution.textOnly && personal.draft.attachmentIds.length > 0)
  const referenceKey = JSON.stringify([scope.namespace, scope.accountId, scope.workspaceId, scope.conversationId, conversation.projectId, directoryPath])
  const activeReference = useRef({ key: referenceKey, visible })
  const referenceRequest = useRef(0)
  activeReference.current = { key: referenceKey, visible }
  useEffect(() => {
    activeReference.current.visible = visible
    return () => { activeReference.current.visible = false; referenceRequest.current += 1 }
  }, [referenceKey, visible])

  const revokeTempUrl = (url?: string) => {
    if (url && url.startsWith("blob:") && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      try {
        URL.revokeObjectURL(url)
      } catch {
        // 忽略重复释放错误。
      }
    }
  }

  const handlePasteImages = (targetScope: ConversationScope, files: readonly File[]) => {
    if (!files.length || !execution.stageImage) return
    const current = draftImagesRef.current
    const remaining = MAX_DRAFT_IMAGES - current.length
    if (remaining <= 0) {
      setImageNotice(`最多只能附带 ${MAX_DRAFT_IMAGES} 张图片，请先移除部分图片。`)
      return
    }
    const accepted = files.slice(0, remaining)
    const skippedCount = files.length - accepted.length
    const sourceScope = { ...targetScope }
    const sourceRefKey = referenceKey
    const tasks = accepted.map(file => {
      const placeholderId = `preparing-${crypto.randomUUID()}`
      const tempUrl = typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(file)
        : undefined
      const guessedMime = inferImageMimeFromName(file.name) ?? "image/png"
      const placeholder: ConversationDraftImage = {
        id: placeholderId,
        name: file.name || "pasted-image.png",
        mimeType: guessedMime,
        sizeBytes: file.size || 0,
        status: "preparing",
        ...(tempUrl ? { previewUrl: tempUrl } : {}),
      }
      return { file, placeholderId, tempUrl, placeholder }
    })

    const withPlaceholders = [...current, ...tasks.map(t => t.placeholder)]
    draftImagesRef.current = withPlaceholders
    onPersonalChange(sourceScope, { kind: "draft-images", images: withPlaceholders })
    setImageNotice(skippedCount > 0 ? `单轮最多 ${MAX_DRAFT_IMAGES} 张图片，已跳过多余的 ${skippedCount} 张。` : null)

    void (async () => {
      let firstError: string | null = null
      for (const task of tasks) {
        const stillSameScope = () => activeReference.current.key === sourceRefKey
        const hasPlaceholder = () => draftImagesRef.current.some(item => item.id === task.placeholderId)
        if (!stillSameScope() || !hasPlaceholder()) {
          revokeTempUrl(task.tempUrl)
          continue
        }
        try {
          const prepared = await preparePastedImage(task.file)
          const usedBytes = draftImagesRef.current
            .filter(item => item.status !== "preparing")
            .reduce((sum, item) => sum + item.sizeBytes, 0)
          if (usedBytes + prepared.bytes.byteLength > MAX_TOTAL_IMAGE_BYTES) {
            throw new Error("单轮图片总大小不能超过 5 MiB，请移除部分图片后再试。")
          }
          if (!stillSameScope() || !hasPlaceholder()) {
            revokeTempUrl(task.tempUrl)
            continue
          }
          const staged = await execution.stageImage!({
            name: prepared.name,
            mimeType: prepared.mimeType,
            bytes: prepared.bytes,
            ...(prepared.width !== undefined ? { width: prepared.width } : {}),
            ...(prepared.height !== undefined ? { height: prepared.height } : {}),
          })
          if (!stillSameScope() || !hasPlaceholder()) {
            revokeTempUrl(task.tempUrl)
            void execution.removeStagedImage?.(staged.id).catch(() => {})
            continue
          }
          let stagedPreviewUrl = task.tempUrl
          if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
            const copy = new Uint8Array(prepared.bytes.byteLength)
            copy.set(prepared.bytes)
            stagedPreviewUrl = URL.createObjectURL(new Blob([copy], { type: staged.mimeType }))
            revokeTempUrl(task.tempUrl)
          }
          if (stagedPreviewUrl) {
            imagePreviewCache.prime(sourceScope.accountId, staged.id, stagedPreviewUrl)
          }
          const readyItem: ConversationDraftImage = {
            ...staged,
            status: "ready",
            ...(stagedPreviewUrl ? { previewUrl: stagedPreviewUrl } : {}),
          }
          const nextImages = draftImagesRef.current.map(item => (item.id === task.placeholderId ? readyItem : item))
          draftImagesRef.current = nextImages
          onPersonalChange(sourceScope, { kind: "draft-images", images: nextImages })
        } catch (error) {
          revokeTempUrl(task.tempUrl)
          if (!firstError) {
            firstError = error instanceof Error ? error.message : "粘贴图片处理失败。"
          }
          if (stillSameScope() && hasPlaceholder()) {
            const nextImages = draftImagesRef.current.filter(item => item.id !== task.placeholderId)
            draftImagesRef.current = nextImages
            onPersonalChange(sourceScope, { kind: "draft-images", images: nextImages })
          }
        }
      }
      if (firstError && activeReference.current.key === sourceRefKey) {
        setImageNotice(firstError)
      }
    })()
  }

  const messageRendering: RenderingActions = {
    ...rendering,
    ...(directoryPath && onOpenFile ? { openFile: async (reference: string, resolved = false) => {
      const request = ++referenceRequest.current
      // 查找较慢时，旧点击不能覆盖用户后来选择的文件或会话。
      const isCurrent = () => activeReference.current.visible && activeReference.current.key === referenceKey && referenceRequest.current === request
      const file = resolveSessionFileReference(reference, directoryPath)
      if (!file) throw new Error("只能打开当前工作目录内的文件。")
      const target = { deviceId: conversation.ownerUserId, projectId: conversation.projectId }
      let path = file.path
      if (!resolved && !file.exact) {
        if (!onRequestFileCandidates) throw new Error("无法查找文件，请从文件树打开。")
        const result = await onRequestFileCandidates(scope, target, {
          requestId: 0, draftRevision: 0, tokenStart: 0, tokenEnd: 0, directory: "", query: path,
        })
        if (!isCurrent()) return
        if (result.status !== "ready") throw new Error(result.message || "文件查找失败。")
        const matches = result.items.filter(item => item.kind !== "directory" && item.name === path).map(item => item.relativePath)
        if (matches.length === 0) throw new Error(result.truncated ? "文件搜索结果不完整，请从文件树打开。" : "未找到文件，请检查工作目录。")
        if (matches.length > 1 || result.truncated) return matches
        path = matches[0]!
      }
      if (!isCurrent()) return
      onOpenFile(scope, target, path, "central", file.line !== undefined ? { line: file.line, endLine: file.endLine } : undefined)
    } } : {}),
  }

  const activeExecution = execution.getView?.(conversation.conversationId)
  const sessionState = activeExecution?.sessionState
  const draftImages = personal.draft.images ?? []
  const imageUnsupported = draftImages.length > 0 && activeExecution?.supportsImagePrompt === false
  const imageUnsupportedReason = "当前 Agent 不支持发送图片，请移除图片或切换支持多模态的 Agent。"
  const providers = execution.getProviders?.()
  const selectedProviderId = execution.getSelectedProviderId?.(conversation.conversationId)
  const canCancel = Boolean(activeExecution?.activeTurnId && execution.cancel)
  const queue = execution.getPromptQueue?.(conversation.conversationId)
  const queueMode = Boolean(execution.promptQueue && (canCancel || queue?.items.length))
  const canEnqueue = queueMode && (canCancel || availability.available) && !directoryNeedsAction
  const canSteer = Boolean(activeExecution?.activeCanSteer && !directoryNeedsAction)
  const onSend = (steer: boolean): NonNullable<ConversationActions["onSend"]> =>
    (targetScope, draftRevision, text, referenceIds, attachmentIds, images) => {
      const persistedImages: PersonalDraftImage[] | undefined = images?.length
        ? images.map(({ id, name, mimeType, sizeBytes, width, height }) => ({
            id,
            name,
            mimeType,
            sizeBytes,
            ...(width !== undefined ? { width } : {}),
            ...(height !== undefined ? { height } : {}),
          }))
        : undefined
      return execution.send!({
        scope: executionScope ?? {
          namespace: targetScope.namespace,
          accountId: targetScope.accountId,
          workspaceId: targetScope.workspaceId,
          projectId: conversation.projectId,
        },
        conversationId: conversation.conversationId,
        directoryPath,
        draftRevision,
        text,
        referenceIds,
        attachmentIds,
        ...(persistedImages?.length ? { images: persistedImages } : {}),
        queue: queueMode,
        steer,
      })
    }
  const isRunning = Boolean(activeExecution?.activeTurnId)
  const canLoadCheckpoints = Boolean(visible && execution.codeCheckpoint && availability.available)

  const loadCheckpointHistory = async () => {
    if (!execution.codeCheckpoint || !availability.available) return
    const seq = ++checkpointRequestSeq.current
    const sourceKey = referenceKey
    try {
      const reply = await execution.codeCheckpoint(conversation.conversationId, { kind: "history" })
      if (checkpointRequestSeq.current !== seq || activeReference.current.key !== sourceKey) return
      if (reply.kind === "history") setCheckpointHistory(reply)
    } catch {
      // 非 Git 目录或本机绑定尚未就绪时静默跳过，不在对话区暴露异常提示。
    }
  }

  useEffect(() => {
    setCheckpointHistory(null)
    setActiveTurnDiff(null)
    setRestoreTurnId(null)
    prevActiveTurnIdRef.current = null
  }, [referenceKey])

  useEffect(() => {
    const currentTurnId = activeExecution?.activeTurnId ?? null
    const prevTurnId = prevActiveTurnIdRef.current
    prevActiveTurnIdRef.current = currentTurnId
    if (prevTurnId && currentTurnId !== prevTurnId) {
      setCheckpointRefreshTick(tick => tick + 1)
    }
  }, [activeExecution?.activeTurnId])

  useEffect(() => {
    if (!canLoadCheckpoints) return
    void loadCheckpointHistory()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canLoadCheckpoints, referenceKey, checkpointRefreshTick])

  useEffect(() => {
    const nextCentral = centralFiles?.activeCentral ?? null
    if (nextCentral !== prevCentralFileRef.current) {
      prevCentralFileRef.current = nextCentral
      if (nextCentral !== null) setActiveTurnDiff(null)
    }
  }, [centralFiles?.activeCentral])

  const activeDiffTurn = activeTurnDiff
    ? checkpointHistory?.turns.find(t => t.turnId === activeTurnDiff.turnId) ?? null
    : null
  const viewingSplit = viewingFile || activeDiffTurn !== null

  useEffect(() => {
    if (!viewingSplit) setPvMax(false)
  }, [viewingSplit])
  const capabilities = buildComposerCapabilities({
    providers,
    selectedProviderId,
    sessionState,
    availability,
    directoryPath,
    running: isRunning,
    textOnly: execution.textOnly,
  })
  const composerProjectTarget = directoryPath || hooks?.onRequestCollaborationCandidates
    ? { deviceId: conversation.ownerUserId, projectId: conversation.projectId }
    : null
  const directoryStatusLabel = directoryPath
    ? (directoryStatus === "checking" ? "检查中"
      : directoryStatus === "confirmation-required" ? "待确认"
        : directoryStatus === "invalid" ? "已失效"
          : directoryStatus === "unavailable" ? "待检查" : undefined)
    : undefined
  const directoryStatusTone: "default" | "warning" | "danger" | undefined =
    directoryStatus === "invalid"
      ? "danger"
      : directoryStatus === "confirmation-required" || directoryStatus === "checking" || directoryStatus === "unavailable"
        ? "warning"
        : undefined
  const canConfirmDirectory = Boolean(directoryPath && directoryStatus === "confirmation-required" && execution.confirmDirectory)
  const triggerConfirmDirectory = () => {
    if (!canConfirmDirectory || !execution.confirmDirectory || confirmingDirectory || isRunning) return
    const sourceKey = referenceKey
    setCapabilityError(null)
    setConfirmingDirectory(true)
    void execution.confirmDirectory(conversation.conversationId).catch(error => {
      // 迟到的异常不能显示到用户后来切换的会话或目录。
      if (activeReference.current.key === sourceKey && activeReference.current.visible) {
        setCapabilityError(error instanceof Error ? error.message : "无法确认目录，请重试或重新选择。")
      }
    }).finally(() => setConfirmingDirectory(false))
  }
  const switchingAvailability = isRunning
    ? { enabled: false, reason: "等待当前回复完成" }
    : { enabled: true }
  const { directory: directoryContext, recentById } = buildDirectoryContextView({
    directoryPath,
    recentDirectories,
    statusLabel: directoryStatusLabel,
    statusTone: directoryStatusTone,
    quickAction: canConfirmDirectory
      ? {
          id: "confirm",
          label: confirmingDirectory ? "正在确认…" : "确认目录",
          availability: { enabled: !confirmingDirectory && !isRunning, reason: isRunning ? "等待当前回复完成" : undefined },
        }
      : undefined,
    confirmItem: canConfirmDirectory
      ? {
          label: confirmingDirectory ? "正在确认…" : "确认并授权此目录",
          availability: { enabled: !confirmingDirectory && !isRunning, reason: isRunning ? "等待当前回复完成" : undefined },
        }
      : undefined,
    switchingAvailability,
    canCopyPath: Boolean(rendering.copyText),
  })
  const upstreamLabel = gitSummary?.upstream
    ? `${gitSummary.upstream.remote}/${gitSummary.upstream.branch} · ↑${gitSummary.upstream.ahead} ↓${gitSummary.upstream.behind}`
    : undefined
  const gitContext = gitSummary?.isGitRepository && gitSummary.branch
    ? {
        branch: gitSummary.branch,
        ...(gitSummary.head ? { head: gitSummary.head } : {}),
        ...(upstreamLabel ? { upstreamLabel } : {}),
        changedCount: gitSummary.changedCount,
        availability: { enabled: true },
        items: [
          {
            id: "open-changes",
            label: "在右侧查看变更",
            description: gitSummary.changedCount > 0 ? `${gitSummary.changedCount} 个未提交变更` : "工作区暂无变更",
            availability: { enabled: Boolean(onOpenChangesPanel) },
          },
          {
            id: "copy-branch",
            label: "复制分支名",
            description: gitSummary.branch,
            availability: { enabled: Boolean(rendering.copyText) },
          },
          {
            id: "refresh-git",
            label: gitSummary.loading ? "正在刷新…" : "刷新 Git 状态",
            availability: { enabled: Boolean(onRefreshGitStatus) && !gitSummary.loading },
          },
        ],
      }
    : undefined
  const directoryReady = Boolean(directoryPath && !directoryNeedsAction && directoryStatus !== "checking")
  const contextMenu: ConversationComposerView["contextMenu"] = {
    title: "添加上下文",
    tooltip: "添加上下文",
    items: [
      {
        id: "files",
        label: "本机文件",
        icon: "file",
        behavior: "custom",
        availability: execution.textOnly
          ? { enabled: false, reason: attachmentUnavailableReason }
          : !directoryPath
            ? { enabled: false, reason: "请先在顶部选择工作目录" }
            : !directoryReady || !onChooseLocalFiles
              ? { enabled: false, reason: availability.reason ?? "当前无法选择本机文件" }
              : { enabled: true },
      },
      {
        id: "folder",
        label: "本机目录",
        icon: "folder",
        behavior: "custom",
        availability: execution.textOnly
          ? { enabled: false, reason: attachmentUnavailableReason }
          : !directoryPath
            ? { enabled: false, reason: "请先在顶部选择工作目录" }
            : !directoryReady || !onChooseLocalDirectories
              ? { enabled: false, reason: availability.reason ?? "当前无法选择本机目录" }
              : { enabled: true },
      },
      {
        id: "mention",
        label: "提及",
        icon: "mention",
        behavior: "mention",
        badge: "工作区与协作",
        availability: composerProjectTarget
          ? { enabled: true }
          : { enabled: false, reason: "请先选择工作目录或连接协作范围" },
      },
      {
        id: "actions",
        label: "命令",
        icon: "action",
        behavior: "command",
        availability: capabilities.commands.length > 0 || availability.available
          ? { enabled: true }
          : { enabled: false, reason: availability.reason ?? "当前 Agent 暂未提供斜杠命令" },
      },
    ],
  }

  const composer: ConversationComposerView = {
    send: hasUnsupportedMaterial
      ? { enabled: false, reason: attachmentUnavailableReason }
      : imageUnsupported
        ? { enabled: false, reason: imageUnsupportedReason }
        : canEnqueue || availability.available
          ? { enabled: true }
          : { enabled: false, reason: availability.reason ?? "本机 Agent 与执行链路尚未接入" },
    cancel: canCancel
      ? { enabled: true }
      : { enabled: false, reason: availability.reason ?? "当前没有可取消的执行" },
    queue: queueMode,
    primaryActions: canCancel ? (queueMode ? "both" : "cancel") : "send",
    statusText: hasUnsupportedMaterial
      ? attachmentUnavailableReason
      : imageUnsupported
        ? imageUnsupportedReason
        : imageNotice
          ? imageNotice
          : canEnqueue || availability.available ? availability.knowledgeStatus?.message : availability.reason ?? "本机 Agent 与运行链路尚未接入，暂不能发送或取消。",
    commands: capabilities.commands,
    agentModel: capabilities.agentModel,
    controls: capabilities.controls,
    projectTarget: composerProjectTarget,
    references: hooks?.references ?? [],
    attachments: personal.draft.attachmentIds.map(rawPath => {
      const isDir = rawPath.endsWith("/") || rawPath.endsWith("\\")
      const clean = rawPath.replace(/[/\\]+$/, "")
      const base = clean.split(/[/\\]/).at(-1) || clean || rawPath
      return {
        id: rawPath,
        label: isDir ? `${base}/` : base,
        path: clean || rawPath,
        kind: isDir ? "directory" : "file",
        availability: execution.textOnly
          ? { enabled: false, reason: attachmentUnavailableReason }
          : { enabled: true },
      }
    }),
    contextBar: {
      directory: directoryContext,
      ...(gitContext ? { git: gitContext } : {}),
    },
    contextMenu,
  }

  const permission = activeExecution?.permission
  const translatedElicitation = !permission && activeExecution?.elicitation
    ? toConversationInteraction(activeExecution.elicitation, {
        retryRevision: activeExecution.elicitationRetryRevision,
        readOnly: false,
        availability: { enabled: true },
        renderPlanPreview: planForm => (
          <div className="session-plan-elicitation-preview">
            <div className="session-plan-elicitation-toolbar">
              <span className="session-plan-elicitation-path">
                {planForm.displayPath || "执行计划预览"}
              </span>
              <button
                type="button"
                className="session-plan-zoom-btn"
                onClick={() => setExpandedPlan({
                  title: planForm.displayPath ? `执行计划 · ${planForm.displayPath}` : "执行计划详情",
                  markdown: planForm.markdown,
                })}
              >
                <IconArrowsMaximize size={13} aria-hidden="true" />
                <span>放大查看</span>
              </button>
            </div>
            <div ref={elicitationPlanRef} className="session-plan-elicitation-markdown">
              <Markdown text={planForm.markdown} actions={messageRendering} />
              <SelectionToolbar
                containerRef={elicitationPlanRef}
                enabled={visible && !(viewingFile && pvMax)}
                onAddToChat={handleAddSelectionToChat}
              />
            </div>
          </div>
        ),
      })
    : null

  const interaction = permission
    ? (() => {
        const described = describePermissionRequest(permission)
        return {
          kind: "approval" as const,
          id: permission.id,
          title: permission.title,
          ...(described.description ? { description: described.description } : {}),
          ...(described.blocks.length ? { preview: <ConversationToolBlocks blocks={described.blocks} /> } : {}),
          readOnly: false,
          availability: { enabled: true },
          retryRevision: activeExecution?.permissionRetryRevision,
          options: permission.options.map(option => ({
            id: option.id,
            label: option.scope ? option.label + " · " + { once: "仅本次", thread: "本会话", project: "本项目目录" }[option.scope] : option.label,
            ...(option.id === "reject_with_feedback" ? { description: "拒绝并在下一步填写原因或修改建议" } : {}),
            tone: option.allows ? "positive" as const : "negative" as const,
            behavior: option.allows ? "confirm" as const : "immediate" as const,
            feedback: "none" as const,
            availability: { enabled: true },
          })),
        }
      })()
    : translatedElicitation?.interaction ?? null

  const projected = activeExecution
    ? projectLocalExecution({ entries, contentRevision, composer }, activeExecution)
    : { entries, contentRevision, composer }
  // 目录阻止发送时，旧执行/上传提示不能盖住当前目录失败原因。
  const view = directoryNeedsAction
    ? { ...projected, composer: { ...projected.composer, statusText: availability.reason } }
    : projected

  const referencedEntries = hooks?.renderHistoryReferences?.(view.entries) ?? view.entries
  // 个人视图的 __solo__ 只是阅读状态命名空间，知识权限始终取真实执行绑定。
  const knowledgeWorkspaceId = executionScope ? executionScope.workspaceId : scope.workspaceId
  const baseEntries = knowledgeWorkspaceId ? withKnowledgeToolFeedback(referencedEntries,window.collaborationApps,knowledgeWorkspaceId,scope.accountId) : referencedEntries
  const matchedTurns = checkpointHistory?.turns.length
    ? matchTurnSpans(baseEntries, checkpointHistory.turns, activeExecution?.activeTurnId)
    : []
  const userActionByIndex = new Map<number, (typeof matchedTurns)[number]["turn"]>()
  const endCardsByIndex = new Map<number, (typeof matchedTurns)[number]["turn"][]>()
  for (const span of matchedTurns) {
    if (!checkpointHistory?.restoreBlocked && (!span.turn.unavailable || span.turn.guards.length > 0)) {
      userActionByIndex.set(span.userIndex, span.turn)
    }
    if (span.turn.files && span.turn.files.length > 0) {
      const list = endCardsByIndex.get(span.endIndex) ?? []
      list.push(span.turn)
      endCardsByIndex.set(span.endIndex, list)
    }
  }
  const renderedEntries: ConversationTimelineEntry[] = []
  for (let index = 0; index < baseEntries.length; index += 1) {
    const entry = baseEntries[index]!
    const revertTurn = userActionByIndex.get(index)
    if (revertTurn && entry.kind === "message" && entry.role === "user") {
      renderedEntries.push({
        ...entry,
        extraActions: (
          <>
            {entry.extraActions}
            <button
              type="button"
              className="wb-conversation-message-action"
              aria-label="回退代码至此消息前"
              title="回退代码至此消息前"
              disabled={isRunning}
              onClick={() => setRestoreTurnId(revertTurn.turnId)}
            >
              <IconRotate2 aria-hidden="true" />
            </button>
          </>
        ),
      })
    } else {
      renderedEntries.push(entry)
    }
    const endTurns = endCardsByIndex.get(index)
    if (endTurns) {
      for (const turn of endTurns) {
        renderedEntries.push({
          kind: "extension",
          id: `turn-checkpoint:${turn.turnId}`,
          coversChangedFiles: true,
          content: (
            <TurnChangedFilesCard
              turn={turn}
              onOpenDiff={(targetTurn, filePath) => setActiveTurnDiff({
                turnId: targetTurn.turnId,
                path: filePath ?? targetTurn.files?.[0]?.path ?? "",
              })}
            />
          ),
        })
      }
    }
  }

  const restoreKey = sessionState?.restoreStatus.kind === "reset"
    ? `${conversation.conversationId}:${sessionState.restoreStatus.sessionId}`
    : null
  const showRestoreBanner = Boolean(capabilities.restoreNotice && restoreKey && dismissedRestoreKey !== restoreKey)
  const activePlans = sessionState?.plans ?? []

  const diagnostic = [...(sessionState?.setupDiagnostics ?? []), ...(sessionState?.teamAssets?.map(s => `${s.title}：${s.message}`) ?? [])].join(" ")
  const aboveTimelineSlot = showRestoreBanner || capabilityError || diagnostic || activePlans.length > 0 ? (
    <div className="session-above-timeline">
      {diagnostic && <p className="session-restore-banner" role="status">{diagnostic}</p>}
      {showRestoreBanner ? (
        <div className="session-restore-banner" role="status">
          <IconAlertTriangle size={14} />
          <span className="session-restore-banner-text">{capabilities.restoreNotice}</span>
          <button
            type="button"
            className="session-banner-dismiss"
            aria-label="关闭恢复提示"
            onClick={() => setDismissedRestoreKey(restoreKey)}
          >
            <IconX size={13} />
          </button>
        </div>
      ) : null}

      {capabilityError ? (
        <div className="session-restore-banner session-restore-banner-error" role="alert">
          <IconAlertTriangle size={14} />
          <span className="session-restore-banner-text">{capabilityError}</span>
          <button
            type="button"
            className="session-banner-dismiss"
            aria-label="关闭错误提示"
            onClick={() => setCapabilityError(null)}
          >
            <IconX size={13} />
          </button>
        </div>
      ) : null}

      {activePlans.length > 0 ? (
        <div className="session-plan-card" aria-label="Agent 执行计划">
          <button
            type="button"
            className="session-plan-header"
            aria-expanded={!planCollapsed}
            onClick={() => setPlanCollapsed(prev => !prev)}
          >
            <span className="session-plan-header-left">
              {planCollapsed ? <IconChevronRight size={14} /> : <IconChevronDown size={14} />}
              <span>执行计划</span>
            </span>
            <span className="session-plan-summary">
              {(() => {
                const entryPlans = activePlans.filter(p => p.kind === "entries")
                const total = entryPlans.reduce((sum, p) => sum + p.entries.length, 0)
                if (total === 0) return `${activePlans.length} 项`
                const done = entryPlans.reduce((sum, p) => sum + p.entries.filter(e => e.status === "completed").length, 0)
                return `${done}/${total} 完成`
              })()}
            </span>
          </button>
          <div
            className="session-plan-collapse"
            data-open={!planCollapsed ? "1" : "0"}
            inert={planCollapsed || undefined}
          >
            <div className="session-plan-collapse-inner">
              <div ref={planBodyRef} className="session-plan-body">
                {activePlans.map((plan, planIdx) => {
                  if (plan.kind === "entries") {
                    return (
                      <ul key={plan.id ?? `entries-${planIdx}`} className="session-plan-entries">
                        {plan.entries.map((entry, entryIdx) => (
                          <li key={`${planIdx}-${entryIdx}`} className={`session-plan-entry is-${entry.status}`}>
                            <span className="session-plan-entry-icon" aria-hidden="true">
                              {entry.status === "completed" ? (
                                <IconCheck size={13} />
                              ) : entry.status === "in_progress" ? (
                                <IconLoader2 size={13} className="session-plan-spin" />
                              ) : (
                                <span className="session-plan-dot" />
                              )}
                            </span>
                            <span className="session-plan-entry-content">{entry.content}</span>
                            <span className={`session-plan-priority is-${entry.priority}`}>
                              {PLAN_PRIORITY_LABEL[entry.priority]}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )
                  }
                  if (plan.kind === "markdown") {
                    return (
                      <div key={plan.id} className="session-plan-markdown">
                        <div className="session-plan-markdown-tools">
                          <button
                            type="button"
                            className="session-plan-zoom-btn"
                            onClick={() => setExpandedPlan({
                              title: "执行计划详情",
                              markdown: plan.content,
                            })}
                          >
                            <IconArrowsMaximize size={12} aria-hidden="true" />
                            <span>放大查看</span>
                          </button>
                        </div>
                        <Markdown text={plan.content} actions={messageRendering} />
                      </div>
                    )
                  }
                  return (
                    <div key={plan.id} className="session-plan-file">
                      <IconFileText size={14} />
                      {messageRendering.openFile ? (
                        <button
                          type="button"
                          className="session-plan-file-link"
                          onClick={() => {
                            void messageRendering.openFile?.(plan.uri).catch(err => {
                              setCapabilityError(err instanceof Error ? err.message : "无法打开计划文件。")
                            })
                          }}
                        >
                          {plan.uri}
                        </button>
                      ) : (
                        <span className="session-plan-file-text">{plan.uri}</span>
                      )}
                    </div>
                  )
                })}
                <SelectionToolbar
                  containerRef={planBodyRef}
                  enabled={visible && !planCollapsed && !(viewingFile && pvMax)}
                  onAddToChat={handleAddSelectionToChat}
                />
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  ) : undefined

  const composerSlot = capabilities.usageBadge || hooks?.composerExtra ? (
    <div className="session-composer-extra">
      {capabilities.usageBadge ? (
        <span className="session-usage-badge" title="当前上下文窗口 Token 占用">
          上下文 {capabilities.usageBadge}
        </span>
      ) : null}
      {hooks?.composerExtra}
    </div>
  ) : undefined

  const queueSlot = queue?.items.length && execution.promptQueue
    ? <PromptQueuePanel key={scope.conversationId} queue={queue} canResume={availability.available && !canCancel}
        onSteer={canSteer && execution.steerQueued ? requestId => execution.steerQueued!(conversation.conversationId, requestId) : undefined}
        onAction={action => execution.promptQueue!(conversation.conversationId, action)} />
    : undefined
  const slots = aboveTimelineSlot || queueSlot || composerSlot
    ? {
        ...(aboveTimelineSlot ? { aboveTimeline: aboveTimelineSlot } : {}),
        ...(queueSlot ? { aboveComposer: queueSlot } : {}),
        ...(composerSlot ? { composer: composerSlot } : {}),
      }
    : undefined

  const restoreTurn = restoreTurnId
    ? checkpointHistory?.turns.find(t => t.turnId === restoreTurnId) ?? null
    : null

  return (
    <section className="session-center" aria-label={conversation.title || "本机会话"}>
      <div className={`session-chat-split${viewingSplit ? " has-split" : ""}${viewingSplit && pvMax ? " is-max" : ""}`}>
        <div className="session-conversation-column">
          {headerBar}
          {attachmentsSlot}
          <div className="session-conversation-wrap">
            {knowledgeWorkspaceId&&<div className="knowledge-draft-entry"><KnowledgeDraftButton key={JSON.stringify([scope.accountId,knowledgeWorkspaceId,scope.conversationId])} scope={{accountId:scope.accountId,workspaceId:knowledgeWorkspaceId,projectId:executionScope ? executionScope.projectId : conversation.projectId,conversationId:conversation.conversationId}} workspaceId={knowledgeWorkspaceId} accountId={scope.accountId} disabled={!visible||!execution.getAvailability(conversation.conversationId).available}/></div>}
            <ConversationView
            revealTarget={revealTarget}
              {...view}
              entries={renderedEntries}
              scope={scope}
              visible={visible && !(viewingSplit && pvMax)}
              interaction={interaction}
              personal={personal}
              actions={{
                onPersonalChange: (targetScope, change) => {
                  if (change.kind === "draft-images") {
                    const nextIds = new Set(change.images.map(item => item.id))
                    for (const prevItem of draftImagesRef.current) {
                      if (!nextIds.has(prevItem.id)) {
                        if (prevItem.id.startsWith("preparing-")) {
                          revokeTempUrl(prevItem.previewUrl)
                        } else {
                          imagePreviewCache.revoke(targetScope.accountId, prevItem.id)
                          if (prevItem.id.startsWith("pending-")) {
                            void execution.removeStagedImage?.(prevItem.id).catch(() => {})
                          }
                        }
                      }
                    }
                    draftImagesRef.current = change.images
                    if (change.images.length === 0) setImageNotice(null)
                  }
                  if (!execution.commitsAcceptedDraft || change.kind !== "clear-draft") onPersonalChange(targetScope, change)
                },
                ...(execution.send ? { onSend: onSend(false),
                  ...(canSteer
                    && isSteerText(composeAnnotatedPrompt(personal.draft.text, personal.draft.annotations ?? []))
                    && !personal.draft.referenceIds.length
                    && !personal.draft.attachmentIds.length
                    && !draftImages.length
                    ? { onSteer: onSend(true) } : {}),
                } : {}),
                ...(execution.cancel
                  ? {
                      onCancel: async targetScope =>
                        execution.cancel!(
                          executionScope ?? {
                            namespace: targetScope.namespace,
                            accountId: targetScope.accountId,
                            workspaceId: targetScope.workspaceId,
                            projectId: conversation.projectId,
                          },
                          conversation.conversationId,
                        ),
                    }
                  : {}),
                onInteractionSubmit: execution.answerPermission || execution.answerElicitation
                  ? async (targetScope, id, answer) => {
                      if (targetScope.conversationId !== scope.conversationId) {
                        throw new Error("交互目标已变更。")
                      }
                      if (permission && permission.id === id) {
                        if (!execution.answerPermission) throw new Error("当前运行宿主不支持权限审批。")
                        if (answer.kind !== "approval") throw new Error("审批回答格式无效。")
                        await execution.answerPermission(conversation.conversationId, id, answer.optionId)
                        return
                      }
                      if (translatedElicitation && translatedElicitation.interaction.id === id) {
                        if (!execution.answerElicitation) throw new Error("当前运行宿主不支持交互表单。")
                        const mapped = toElicitationAnswer(translatedElicitation.form, answer)
                        await execution.answerElicitation(conversation.conversationId, id, mapped)
                        return
                      }
                      throw new Error("当前交互请求已结束或变更。")
                    }
                  : undefined,
                onCommand: (targetScope, itemId) => {
                  if (targetScope.conversationId !== scope.conversationId) return
                  const next = applyLeadingSlashCommand(personal.draft.text, itemId)
                  onPersonalChange(targetScope, {
                    kind: "draft-text",
                    text: next.text,
                    selectionStart: next.cursor,
                    selectionEnd: next.cursor,
                  })
                },
                onCapabilitySelect: (targetScope, controlId, itemId) => {
                  onCapabilitySelect?.(targetScope, controlId, itemId)
                  if (targetScope.conversationId !== scope.conversationId) return
                  setCapabilityError(null)
                  if (controlId === "agent") {
                    void execution.selectProvider?.(conversation.conversationId, itemId).catch(error => {
                      setCapabilityError(error instanceof Error ? error.message : "切换 Agent 失败。")
                    })
                    return
                  }
                  if (controlId === "mode") {
                    void execution.setMode?.(conversation.conversationId, itemId).catch(error => {
                      setCapabilityError(error instanceof Error ? error.message : "切换会话模式失败。")
                    })
                    return
                  }
                  if (controlId.startsWith("config:")) {
                    const configId = controlId.slice("config:".length)
                    const option = sessionState?.configOptions.find(item => item.id === configId)
                    const value = option?.type === "boolean" ? itemId === "true" : itemId
                    void execution.setConfigOption?.(conversation.conversationId, configId, value).catch(error => {
                      setCapabilityError(error instanceof Error ? error.message : "更新会话配置失败。")
                    })
                  }
                },
                onReferenceAction: hooks?.onReferenceAction,
                onRequestCollaborationCandidates: hooks?.onRequestCollaborationCandidates,
                onSelectCollaborationCandidate: hooks?.onSelectCollaborationCandidate,
                onRequestFileCandidates,
                onOpenFile,
                onAddSelectionToChat: (targetScope, selection) => {
                  if (targetScope.conversationId === scope.conversationId) {
                    handleAddSelectionToChat(selection)
                  }
                },
                onDirectoryContextAction: (targetScope, itemId) => {
                  if (targetScope.conversationId !== scope.conversationId) return
                  handleDirectoryContextAction({
                    itemId,
                    directoryPath,
                    recentById,
                    onConfirmDirectory: triggerConfirmDirectory,
                    onChooseDirectory,
                    onSelectDirectory,
                    onCopyPath: path => { void rendering.copyText?.(path).catch(() => {}) },
                  })
                },
                onGitContextAction: (targetScope, itemId) => {
                  if (targetScope.conversationId !== scope.conversationId) return
                  if (itemId === "open-changes") onOpenChangesPanel?.()
                  else if (itemId === "copy-branch" && gitSummary?.branch) void rendering.copyText?.(gitSummary.branch).catch(() => {})
                  else if (itemId === "refresh-git") onRefreshGitStatus?.()
                },
                onContextMenuAction: (targetScope, itemId) => {
                  if (targetScope.conversationId !== scope.conversationId) return
                  if (itemId === "files") onChooseLocalFiles?.()
                  else if (itemId === "folder") onChooseLocalDirectories?.()
                },
                ...(execution.stageImage ? {
                  onPasteImages: (targetScope, files) => {
                    if (targetScope.conversationId === scope.conversationId) {
                      handlePasteImages(targetScope, files)
                    }
                  },
                } : {}),
                ...(execution.readImage ? {
                  onResolveImagePreview: (targetScope, imageId) =>
                    imagePreviewCache.resolve(targetScope.accountId, imageId, id => execution.readImage!(id)),
                } : {}),
                rendering: messageRendering,
              }}
              slots={slots}
            />
          </div>
        </div>
        {viewingSplit ? (
          <div className="session-central-file-pane">
            {activeDiffTurn && execution.codeCheckpoint ? (
              <TurnDiffPane
                turn={activeDiffTurn}
                selectedPath={activeTurnDiff?.path ?? activeDiffTurn.files?.[0]?.path ?? ""}
                restoreBlocked={checkpointHistory?.restoreBlocked}
                running={isRunning}
                maximized={pvMax}
                onSelectPath={path => setActiveTurnDiff({ turnId: activeDiffTurn.turnId, path })}
                onToggleMaximized={() => setPvMax(value => !value)}
                onClose={() => setActiveTurnDiff(null)}
                onRequestRestore={turn => setRestoreTurnId(turn.turnId)}
                run={action => execution.codeCheckpoint!(conversation.conversationId, action)}
              />
            ) : centralFiles && viewingFile ? (
              <SessionCentralFilePanels
                state={centralFiles}
                maximized={pvMax}
                onToggleMaximized={() => setPvMax(value => !value)}
                onAddSelectionToChat={handleAddSelectionToChat}
              />
            ) : null}
          </div>
        ) : null}
      </div>
      {restoreTurn && execution.codeCheckpoint ? (
        <CheckpointRestoreDialog
          turn={restoreTurn}
          running={isRunning}
          run={action => execution.codeCheckpoint!(conversation.conversationId, action)}
          onClose={() => setRestoreTurnId(null)}
          onRestored={loadCheckpointHistory}
        />
      ) : null}
      {expandedPlan ? (
        <div
          className="session-plan-zoom-backdrop"
          role="presentation"
          onMouseDown={event => {
            if (event.target === event.currentTarget) setExpandedPlan(null)
          }}
        >
          <div className="session-plan-zoom-dialog" role="dialog" aria-modal="true" aria-label={expandedPlan.title}>
            <div className="session-plan-zoom-head">
              <div className="session-plan-zoom-title-group">
                <h3>{expandedPlan.title}</h3>
                {expandedPlan.subtitle ? <span>{expandedPlan.subtitle}</span> : null}
              </div>
              <button
                type="button"
                className="session-plan-zoom-close"
                aria-label="关闭放大查看"
                onClick={() => setExpandedPlan(null)}
              >
                <IconX size={16} aria-hidden="true" />
              </button>
            </div>
            <div ref={expandedPlanBodyRef} className="session-plan-zoom-body">
              <Markdown text={expandedPlan.markdown} actions={messageRendering} />
              <SelectionToolbar
                containerRef={expandedPlanBodyRef}
                enabled={visible}
                onAddToChat={handleAddSelectionToChat}
              />
            </div>
          </div>
        </div>
      ) : null}
    </section>
  )
}
