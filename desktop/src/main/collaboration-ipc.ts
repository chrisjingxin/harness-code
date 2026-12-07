import { TeamAssetsService } from "./team-assets/service.js"
import { bindTeamAssetsIpc } from "./team-assets/ipc.js"
import { KnowledgeDraftService } from "./knowledge-drafts/service.js"
import { bindKnowledgeDraftIpc } from "./knowledge-drafts/ipc.js"
import { bindWorkspaceIpc } from "./workspace-ipc.js"
/**
 * 【功能定义】桌面身份、项目会话、协作应用与个人视图 IPC 装配入口：
 * 统一经 `ipc-guard.ts` 校验来源与参数数量 → 强类型参数/请求体守卫 → 窗口工作区守卫 → 不含凭据的安全结果。
 *
 * 【协作边界】
 * - 保留 `bindLocalExecutionIpc` 装配接点供独立本机 ACP 执行桥接使用。
 * - 所有 `CollaborationAppsHost` 通道均由编译期映射表逐项绑定，不再使用绕过类型检查的动态下标强转。
 */
import { app, safeStorage, dialog, shell } from "electron"
import type { BrowserWindow } from "electron"
import { createHash, randomUUID } from "node:crypto"
import { isRendererReachable, safeSendToWindow } from "./main-safety.js"
import { resolveDesktopServiceOrigin, resolvePackagedWorkerUrl } from "./runtime-config.js"
import { createWindowCloseCoordinator } from "./window-close.js"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type {
  CollaborationAppsHost,
  ProjectReadAction,
} from "../shared/index.js"
import type {
  CollaborationResult,
  ConversationRegisterRequest,
  ConversationStatus,
  KnowledgeCreateRequest,
  KnowledgeUpdateRequest,
  SnapshotCreateRequest,
  TaskConversationRequest,
  TaskCreateRequest,
  TaskPatchRequest,
  TaskStatus,
  TaskTransitionRequest,
  UserSummary,
  WorkspaceSummary,
} from "@workbench/collaboration-client/types"
import { CollaborationState, ConversationUploads, type CollaborationClient } from "@workbench/collaboration-client"
import {
  createCollaborationIpcRegistrar,
  formatIpcError,
  isNonEmptyString,
  isNonNegativeSafeInteger,
  isNullableUuid,
  isPlainObject,
  isPositiveSafeInteger,
  isUserId,
  isUuid,
} from "./ipc-guard.js"
import { harnessMetaAdapter } from "@workbench/harness-acp"
import {
  createLocalExecutionCoordinator,
  LocalConversationStore,
  LocalDirectoryService,
  LocalImageStore,
  PersonalStore,
  type LocalExecutionRuntime,
} from "@workbench/local-core"
import {
  createDesktopCollaborationHooks,
  createDesktopWorkspaceVerifier,
  createWindowExecutionSink,
} from "./local-core-adapters.js"
import { bindLocalConversationsIpc } from "./local-conversations-ipc.js"
import { bindLocalExecutionIpc } from "./local-execution-ipc.js"
import { bindOrganizationIpc } from "./organization-ipc.js"
import { bindProjectUpdatesIpc } from "./project-updates-ipc.js"
import { bindInboxIpc } from "./inbox-ipc.js"
import { bindWorkbenchContextIpc } from "./workbench-context/context-ipc.js"
import { WorkbenchContextService } from "./workbench-context/service.js"
import type { DeepLinkBroker } from "./deep-link.js"
import { DesktopSearchRuntime } from "./search/desktop-runtime.js"
import { isDesktopSearchRequest } from "./search/ipc.js"
import { TaskDeliveryService } from "./task-delivery/service.js"
import { isTaskDeliveryInput, isTaskDeliverySelection } from "./task-delivery/validation.js"
import { AttachmentsService } from "./attachments/service.js"
import { bindAttachmentsIpc } from "./attachments/ipc.js"
import { attachmentChannels } from "../shared/attachments-host.js"

const CONVERSATION_STATUSES = new Set(["idle", "running", "waiting_approval", "error"])
const TASK_STATUSES = new Set(["todo", "doing", "review", "done", "cancelled"])
const LAST_KNOWN_IDENTITY_FILE = "last-known-identity.json"

type PersistedIdentity = {
  readonly version: 1
  readonly originHash: string
  readonly user: UserSummary
  readonly workspaces: readonly WorkspaceSummary[]
}

function originDigest(origin: string): string {
  return createHash("sha256").update(origin).digest("hex")
}

function readPersistedIdentity(userData: string, origin: string): { user: UserSummary; workspaces: WorkspaceSummary[] } | undefined {
  if (!origin) return undefined
  const file = join(userData, LAST_KNOWN_IDENTITY_FILE)
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<PersistedIdentity>
    if (
      !parsed
      || parsed.version !== 1
      || parsed.originHash !== originDigest(origin)
      || !isPlainObject(parsed.user)
      || !isUserId(parsed.user.id)
      || typeof parsed.user.userNo !== "string"
      || typeof parsed.user.userName !== "string"
      || !Array.isArray(parsed.workspaces)
    ) {
      return undefined
    }
    return {
      user: parsed.user as unknown as UserSummary,
      workspaces: parsed.workspaces as WorkspaceSummary[],
    }
  } catch {
    return undefined
  }
}

function writePersistedIdentity(userData: string, origin: string, user: UserSummary, workspaces: readonly WorkspaceSummary[]): void {
  if (!origin) return
  const target = join(userData, LAST_KNOWN_IDENTITY_FILE)
  const temp = `${target}.${randomUUID()}.tmp`
  try {
    mkdirSync(userData, { recursive: true, mode: 0o700 })
    const payload: PersistedIdentity = {
      version: 1,
      originHash: originDigest(origin),
      user,
      workspaces,
    }
    writeFileSync(temp, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 })
    renameSync(temp, target)
  } catch {
    try { rmSync(temp, { force: true }) } catch { /* ignore */ }
  }
}

function clearPersistedIdentity(userData: string): void {
  try {
    rmSync(join(userData, LAST_KNOWN_IDENTITY_FILE), { force: true })
  } catch { /* ignore */ }
}

const invalidAppRequest = () => Promise.resolve(formatIpcError("INVALID_REQUEST", "请求参数无效。"))

function isProjectReadAction(value: unknown): value is ProjectReadAction {
  if (!isPlainObject(value) || typeof value.kind !== "string") return false
  switch (value.kind) {
    case "listDirectory":
      return typeof value.directory === "string" && (value.cursor === undefined || typeof value.cursor === "string")
    case "searchCandidates":
      return typeof value.directory === "string" && typeof value.query === "string"
        && (value.limit === undefined || isPositiveSafeInteger(value.limit))
    case "readPreview":
      return typeof value.path === "string"
    case "gitStatus":
      return true
    case "gitDiff":
      return typeof value.snapshot === "string" && typeof value.path === "string"
    default:
      return false
  }
}

function isConversationQuery(value: unknown): value is { ownerId?: string; status?: ConversationStatus } | undefined {
  if (value === undefined) return true
  if (!isPlainObject(value) || Object.keys(value).some(key => key !== "ownerId" && key !== "status")) return false
  if (value.ownerId !== undefined && !isUserId(value.ownerId)) return false
  return value.status === undefined || (typeof value.status === "string" && CONVERSATION_STATUSES.has(value.status))
}

function isHistoryLimit(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 500)
}

function isConversationRegisterRequest(value: unknown): value is ConversationRegisterRequest {
  if (!isPlainObject(value) || typeof value.requestId !== "string") return false
  if (value.title !== undefined && typeof value.title !== "string") return false
  if (value.repositoryIds !== undefined
    && (!Array.isArray(value.repositoryIds) || !value.repositoryIds.every(item => typeof item === "string"))) {
    return false
  }
  if (value.conversationId !== undefined && !isUuid(value.conversationId)) return false
  if (value.shareMode !== undefined && value.shareMode !== "full" && value.shareMode !== "summary_only") return false
  if (value.initialBrief !== undefined) {
    if (!isPlainObject(value.initialBrief)) return false
    const brief = value.initialBrief
    if (brief.status !== undefined && (typeof brief.status !== "string" || !CONVERSATION_STATUSES.has(brief.status))) return false
    if (brief.briefSource !== undefined && brief.briefSource !== "rule" && brief.briefSource !== "agent") return false
    if (brief.briefText !== undefined && brief.briefText !== null && typeof brief.briefText !== "string") return false
  }
  return true
}

function isSnapshotRange(value: unknown): value is SnapshotCreateRequest["range"] {
  if (value === undefined) return true
  if (!isPlainObject(value) || typeof value.type !== "string") return false
  switch (value.type) {
    case "latest":
      return value.count === undefined || typeof value.count === "number"
    case "through":
      return typeof value.toSequence === "number"
    case "range":
      return typeof value.fromSequence === "number" && typeof value.toSequence === "number"
    case "brief":
      return true
    default:
      return false
  }
}

function isSnapshotCreateRequest(value: unknown): value is SnapshotCreateRequest {
  return isPlainObject(value) && typeof value.sourceConversationId === "string" && isSnapshotRange(value.range)
}

function isTaskCreateRequest(value: unknown): value is TaskCreateRequest {
  return isPlainObject(value)
    && typeof value.title === "string"
    && typeof value.description === "string"
    && typeof value.assigneeId === "string"
    && typeof value.requestId === "string"
    && (value.snapshotIds === undefined || (Array.isArray(value.snapshotIds) && value.snapshotIds.every(item => typeof item === "string")))
    && (value.knowledgeRefs === undefined || (Array.isArray(value.knowledgeRefs)
      && value.knowledgeRefs.every(ref => isPlainObject(ref) && typeof ref.knowledgeId === "string" && typeof ref.versionId === "string")))
}

function isTaskPatchRequest(value: unknown): value is TaskPatchRequest {
  return isPlainObject(value)
    && typeof value.description === "string"
    && typeof value.expectedVersion === "number"
    && typeof value.requestId === "string"
}

function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === "string" && TASK_STATUSES.has(value)
}

function isTaskTransitionRequest(value: unknown): value is TaskTransitionRequest {
  return isPlainObject(value)
    && Object.keys(value).every(key => ["targetStatus", "expectedVersion", "requestId", "note", "delivery"].includes(key))
    && isTaskStatus(value.targetStatus)
    && isPositiveSafeInteger(value.expectedVersion)
    && isUuid(value.requestId)
    && (value.note === undefined || (typeof value.note === "string" && [...value.note].length <= 1024))
    && (value.targetStatus !== "todo" || (typeof value.note === "string" && Boolean(value.note.trim())))
    && (value.targetStatus === "review" ? isTaskDeliveryInput(value.delivery) : value.delivery === undefined)
}

function isTaskConversationRequest(value: unknown): value is TaskConversationRequest {
  return isPlainObject(value)
    && typeof value.conversationId === "string"
    && typeof value.expectedVersion === "number"
    && typeof value.requestId === "string"
}

function isKnowledgeCreateRequest(value: unknown): value is KnowledgeCreateRequest {
  return isPlainObject(value)
    && typeof value.termKey === "string"
    && typeof value.category === "string"
    && typeof value.title === "string"
    && typeof value.text === "string"
}

function isKnowledgeUpdateRequest(value: unknown): value is KnowledgeUpdateRequest {
  return isPlainObject(value)
    && typeof value.category === "string"
    && typeof value.title === "string"
    && typeof value.text === "string"
    && typeof value.expectedVersion === "number"
}

/** 绑定工作台主窗口的协作与本机目录 IPC；窗口关闭时统一释放所有监听和子模块句柄。 */
export function bindCollaborationIpc(
  window: BrowserWindow,
  trustedUrl: string,
  onCloseAborted: () => void,
  runtime: LocalExecutionRuntime,
  deepLinkBroker?: DeepLinkBroker,
  closeOptions?: { readonly isQuitting?: () => boolean; readonly isSignalQuit?: () => boolean },
) {
  const origin = resolveDesktopServiceOrigin()
  const userData = app.getPath("userData")
  const initialIdentity = origin ? readPersistedIdentity(userData, origin) : undefined
  // 支持离线走查环境变量：保持相同服务 origin 以便命中本地会话存储，同时将所有网络请求拦截为断网故障。
  const offlineTransport: typeof fetch | undefined = process.env.WORKBENCH_SIMULATE_OFFLINE === "1"
    ? async () => { throw new TypeError("Simulated offline transport") }
    : undefined
  const identity = new CollaborationState(
    origin,
    offlineTransport,
    initialIdentity ? { initialIdentity } : undefined,
  )
  const client = identity.network()
  const localConversations = new LocalConversationStore(app.getPath("userData"), origin ?? "")
  const personal = new PersonalStore(
    identity,
    client ? origin! : "",
    app.getPath("userData"),
    localConversations,
    createDesktopWorkspaceVerifier(identity),
  )
  const localDirectory = new LocalDirectoryService(() => identity.personalIdentity()?.accountId ?? null)
  const uploads = client
    ? new ConversationUploads(
        join(app.getPath("userData"), "conversation-uploads"),
        {
          watermark: async (scope, signal) => {
            const detail = await client.getProjectConversation(scope.workspaceId, scope.projectId, scope.conversationId, signal)
            if (!detail.ok) return detail
            if (detail.value.conversation.ownerUserId !== scope.accountId) {
              return formatIpcError("CONVERSATION_FORBIDDEN", "仅会话创建者可执行该操作。")
            }
            if (detail.value.conversation.shareStatus === "stopped") {
              return formatIpcError("CONVERSATION_SHARING_STOPPED", "该会话已停止团队共享。")
            }
            return { ok: true, value: detail.value.conversation.syncedSequence }
          },
          upload: (scope, request, signal) =>
            client.syncConversation(scope.workspaceId, scope.projectId, scope.conversationId, request, signal),
        },
        notice => {
          if (notice.sharingStopped) {
            void localConversations.markSharingStopped(notice.scope.accountId, notice.scope.conversationId).catch(() => {})
          } else if (!notice.failure && notice.syncedSequence !== undefined) {
            void localConversations.updateSyncedSequence(
              notice.scope.accountId,
              notice.scope.conversationId,
              notice.syncedSequence,
            ).catch(() => {})
          }
          if (identity.personalIdentity()?.accountId === notice.scope.accountId) {
            safeSendToWindow(window, "workbench:local-execution:notice", notice)
          }
        },
      )
    : null
  const teamAssets = new TeamAssetsService({
    identity, userData, origin: origin ?? "http://unconfigured.invalid",
    chooseDirectory: async () => {
      const result = await dialog.showOpenDialog(window,{title:"选择团队 Skill 文本包目录",properties:["openDirectory"]})
      return result.canceled ? null : result.filePaths[0] ?? null
    },
    chooseFile: async kind => {
      const result = await dialog.showOpenDialog(window,{title:kind === "credentials" ? "导入本机 MCP 凭据 JSON（不上传）" : "选择模板指定的预装 MCP 程序入口",properties:["openFile"],...(kind === "credentials" ? {filters:[{name:"本机凭据",extensions:["json"]}]} : {})})
      return result.canceled ? null : result.filePaths[0] ?? null
    },
    confirmProgram: async (path,template) => (await dialog.showMessageBox(window,{
      type:"warning",message:"确认本机 MCP 程序入口",detail:`将由后续 Agent 启动已安装程序：${path}\n参数：${template.args.join(" ")}\n本操作不安装程序，也不修改全局配置。`,buttons:["取消","确认入口"],defaultId:0,cancelId:0,noLink:true,
    })).response === 1,
    secure:{
      // Linux 的 basic_text 仅是明文替代，不能满足团队凭据加密保存。
      isAvailable:()=>safeStorage.isEncryptionAvailable() && (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text"),
      encrypt:text=>safeStorage.encryptString(text),
      decrypt:bytes=>safeStorage.decryptString(bytes),
    },
  })
  const context = new WorkbenchContextService({
    assets:teamAssets,
    onAssetsChanged:(scope,bindingId)=>execution.refreshContextState(scope,bindingId),
    origin: origin ?? "http://unconfigured.invalid",
    identity,
    authorizeBinding: async scope => {
      const local = await localConversations.getRecord(scope.accountId, scope.conversationId).catch(() => null)
      if (local) return local.workspaceId === scope.workspaceId && local.projectId === scope.projectId
      if (scope.workspaceId === null || scope.projectId === null) return false
      const detail = await identity.getProjectConversation(scope.workspaceId, scope.projectId, scope.conversationId)
      return detail.ok && detail.value.conversation.ownerUserId === scope.accountId
    },
    onFeedback: feedback => {
      const result = feedback.result
      const failed = ["error", "conflict", "unavailable"].includes(result.status)
      safeSendToWindow(window, "workbench:local-execution:notice", {
        kind: "context-tool", scope: feedback.scope, bindingId: feedback.bindingId, requestId: feedback.turnId,
        tool: {
          id: feedback.toolId, kind: "other", title: "message" in result ? result.message : "已读取项目记忆。",
          status: failed ? "failed" : "completed",
          output: JSON.stringify(result, null, 2),
        },
      })
    },
  })
  const search = new DesktopSearchRuntime({ identity, client, origin: origin ?? "http://unconfigured.invalid", userData,
    localConversations, personal, memory: context.store, workerUrl: resolvePackagedWorkerUrl("./search-index-worker.js", import.meta.url) })
  localConversations.prepareReferenceStore(() => search.prepareReferences())
  const unwatchSearch = search.onChanged(status => {
    safeSendToWindow(window, "workbench:search:changed", status)
  })
  const unbindContext = bindWorkbenchContextIpc(window, trustedUrl, identity, context)
  const localImages = new LocalImageStore(join(app.getPath("userData"), "local-images"))
  const execution = createLocalExecutionCoordinator(
    createWindowExecutionSink(window),
    identity,
    uploads,
    runtime,
    {
    grantsDir: join(app.getPath("userData"), "local-execution-grants"),
    checkpointsDir: join(app.getPath("userData"), "local-checkpoints"),
    images: localImages,
    metaAdapter: harnessMetaAdapter,
    collaborationHooks: createDesktopCollaborationHooks(identity),
    confirmCheckpointRestore: async path => {
      const result = await dialog.showMessageBox(window, {
        type: "warning",
        message: "确认工作树专用并还原文件？",
        detail: "请确认以下 linked worktree 只供当前会话使用。将应用预览中的文件改动。\n\n" + path,
        buttons: ["取消", "确认还原"],
        defaultId: 0, cancelId: 0, noLink: true,
      })
      return result.response === 1
    },
    origin: origin ?? "",
    personal,
    localConversations,
    onLocalConversationChanged: conversationId => {
      if (identity.personalIdentity()) {
        safeSendToWindow(window, "workbench:local-conversations:changed", { conversationId })
      }
    },
    contextAssembler: context,
    contextSession: {
      prepare: (scope, bindingId) => context.prepareSession(scope, bindingId),
      release: (scope, bindingId) => context.revokeSession(scope, bindingId),
    },
    confirmDirectoryPrompt: async path => {
      const result = await dialog.showMessageBox(window, {
        type: "question",
        message: "确认此会话的工作目录",
        detail: `允许本机会话在以下目录运行 Agent，并在下次登录时恢复此选择？\n\n${path}`,
        buttons: ["确认目录", "取消"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      })
      return result.response === 0
    },
  })
  const knowledgeDrafts=new KnowledgeDraftService(identity,localConversations,runtime,context,(scope,path,provider)=>execution.prepare(scope,path,provider),state=>{
    safeSendToWindow(window,"workbench:knowledge-drafts:state",state)
  },personal)
  const taskDelivery = new TaskDeliveryService(identity, uploads, execution)
  const unbindKnowledgeDrafts=bindKnowledgeDraftIpc(window,trustedUrl,knowledgeDrafts)
  const unbindExecution = execution ? bindLocalExecutionIpc(window, trustedUrl, execution) : () => {}
  const unbindLocalConversations = bindLocalConversationsIpc(window, trustedUrl, identity, localConversations, uploads, undefined, {
    cleanup: execution ? {
      isBusy: (accountId, conversationId) => execution.hasActiveTurn(accountId, conversationId),
      forget: async (accountId, conversationId) => {
        await execution.forgetConversation(accountId, conversationId).catch(() => {})
        await personal.removeConversation(accountId, conversationId).catch(() => {})
      },
    } : undefined,
    revealPath: path => shell.openPath(path),
  })
  const unbindWorkspace = bindWorkspaceIpc(window, trustedUrl, identity)
  const unbindOrganization = bindOrganizationIpc(window, trustedUrl, identity)
  const unbindProjectUpdates = bindProjectUpdatesIpc(window, trustedUrl, identity, origin ?? "", workspaceId => context.knowledge.invalidate(workspaceId))
  const unbindInbox = bindInboxIpc(window, trustedUrl, identity, origin ?? "")
  const attachmentService = new AttachmentsService({
    identity,
    root: join(userData, "shared-attachment-selections", originDigest(origin ?? "unconfigured")),
    chooseFiles: async () => {
      const result = await dialog.showOpenDialog(window, { title: "选择共享给项目成员的附件", properties: ["openFile", "multiSelections"] })
      return result.canceled ? [] : result.filePaths
    },
    chooseSave: async name => {
      const result = await dialog.showSaveDialog(window, { title: "另存共享附件", defaultPath: name })
      return result.canceled ? null : result.filePath ?? null
    },
    notify: notice => {
      safeSendToWindow(window, attachmentChannels.notice, notice)
    },
  })
  const unbindAttachments = bindAttachmentsIpc(window, trustedUrl, attachmentService)
  const unbindTeamAssets = bindTeamAssetsIpc(window,trustedUrl,teamAssets)

  const unsubscribe = identity.onStateChanged(state => {
    if (state.status === "signedIn" && origin) {
      writePersistedIdentity(userData, origin, state.user, state.workspaces)
    } else if (state.status === "signedOut" && state.reason === "expired") {
      clearPersistedIdentity(userData)
    }
    uploads?.useAccount(state.status === "signedIn" ? state.user.id : null)
    deepLinkBroker?.setSignedIn(state.status === "signedIn")
    safeSendToWindow(window, "collaboration:state", state)
  })

  const ipc = createCollaborationIpcRegistrar({
    window,
    trustedUrl,
    messages: {
      sourceRejected: "不允许的身份请求来源。",
      invalidRequest: "请求参数无效。",
      internalError: "操作暂时无法完成。",
    },
  })

  ipc.handle("workbench:search:query", 1, input => isDesktopSearchRequest(input) ? search.query(input) : formatIpcError("INVALID_REQUEST", "搜索条件无效。"))
  ipc.handle("workbench:search:rebuild", 0, () => search.rebuildLocalIndex())
  ipc.handle("collaboration:get-state", 0, () => identity.getState())
  ipc.handle("collaboration:demo-users", 0, () => identity.listDemoUsers())
  ipc.handle("collaboration:sign-in", 1, userNo => typeof userNo === "string" && /^[0-9a-z][0-9a-z_-]{0,31}$/.test(userNo)
    ? identity.signIn(userNo) : formatIpcError("INVALID_REQUEST", "员工工号无效。"))
  ipc.handle("collaboration:sign-out", 0, () => {
    clearPersistedIdentity(userData)
    return identity.signOut()
  })
  ipc.handle("collaboration:members", 1, id => isUuid(id) ? identity.listMembers(id) : formatIpcError("INVALID_REQUEST", "工作区标识无效。"))

  // 显式按 CollaborationAppsHost 逐一注册编译期受检处理器，保证方法名、参数个数与返回契约一致。
  function handleApp<K extends keyof CollaborationAppsHost>(
    name: K,
    count: Parameters<CollaborationAppsHost[K]>["length"],
    invoke: (networkClient: CollaborationClient, workspaceId: string, args: readonly unknown[]) => ReturnType<CollaborationAppsHost[K]>,
  ) {
    ipc.handle(`workbench:collaboration-apps:${name}`, count, (workspaceId, ...args) => {
      if (!isUuid(workspaceId)) return formatIpcError("INVALID_REQUEST", "工作区标识无效。")
      return identity.withWorkspace(
        workspaceId,
        async (networkClient): Promise<CollaborationResult<unknown>> => {
          const result = await invoke(networkClient, workspaceId, args)
          if (result.ok && ["createKnowledge", "editKnowledge", "archiveKnowledge", "reviewKnowledgeProposal"].includes(name)) context.knowledge.invalidate(workspaceId)
          return result
        },
        { publishConnectionError: false },
      )
    })
  }

  handleApp("createSnapshot", 3, (c, ws, [projectId, request]) =>
    isUuid(projectId) && isSnapshotCreateRequest(request) ? c.createSnapshot(ws, projectId, request) : invalidAppRequest())
  handleApp("readSnapshot", 3, (c, ws, [projectId, snapshotId]) =>
    isUuid(projectId) && isUuid(snapshotId) ? c.readSnapshot(ws, projectId, snapshotId) : invalidAppRequest())
  handleApp("listTasks", 3, (c, ws, [projectId, afterId]) =>
    isUuid(projectId) && isNullableUuid(afterId) ? c.listTasks(ws, projectId, afterId) : invalidAppRequest())
  handleApp("readTask", 3, (c, ws, [projectId, taskId]) =>
    isUuid(projectId) && isUuid(taskId) ? c.readTask(ws, projectId, taskId) : invalidAppRequest())
  handleApp("listTaskSubmissions", 4, (c, ws, [projectId, taskId, afterNumber]) =>
    isUuid(projectId) && isUuid(taskId) && (afterNumber === null || isPositiveSafeInteger(afterNumber))
      ? c.listTaskSubmissions(ws, projectId, taskId, afterNumber) : invalidAppRequest())
  handleApp("readTaskSubmission", 4, (c, ws, [projectId, taskId, submissionId]) =>
    isUuid(projectId) && isUuid(taskId) && isUuid(submissionId) ? c.readTaskSubmission(ws, projectId, taskId, submissionId) : invalidAppRequest())
  handleApp("prepareTaskDelivery", 4, (_c, ws, [projectId, taskId, selection]) =>
    isUuid(projectId) && isUuid(taskId) && isTaskDeliverySelection(selection)
      ? taskDelivery.prepare(ws, projectId, taskId, selection) : invalidAppRequest())
  handleApp("createTask", 3, (c, ws, [projectId, request]) =>
    isUuid(projectId) && isTaskCreateRequest(request) ? c.createTask(ws, projectId, request) : invalidAppRequest())
  handleApp("editTask", 4, (c, ws, [projectId, taskId, request]) =>
    isUuid(projectId) && isUuid(taskId) && isTaskPatchRequest(request) ? c.editTask(ws, projectId, taskId, request) : invalidAppRequest())
  handleApp("transitionTask", 4, async (c, ws, [projectId, taskId, request]) => {
    if (!isUuid(projectId) || !isUuid(taskId) || !isTaskTransitionRequest(request)) return invalidAppRequest()
    const verified = await taskDelivery.verify(ws, projectId, taskId, request)
    return verified.ok ? c.transitionTask(ws, projectId, taskId, request) : verified
  })
  handleApp("linkTaskConversation", 4, (c, ws, [projectId, taskId, request]) =>
    isUuid(projectId) && isUuid(taskId) && isTaskConversationRequest(request) ? c.linkTaskConversation(ws, projectId, taskId, request) : invalidAppRequest())
  handleApp("listKnowledge", 4, (c, ws, [query, afterId, options]) =>
    typeof query === "string" && isNullableUuid(afterId) ? c.listKnowledge(ws, query, afterId, options as import("@workbench/collaboration-client/types").KnowledgeQuery | undefined) : invalidAppRequest())
  handleApp("readKnowledge", 2, (c, ws, [knowledgeId]) =>
    isUuid(knowledgeId) ? c.readKnowledge(ws, knowledgeId) : invalidAppRequest())
  handleApp("createKnowledge", 2, (c, ws, [request]) =>
    isKnowledgeCreateRequest(request) ? c.createKnowledge(ws, request) : invalidAppRequest())
  handleApp("editKnowledge", 3, (c, ws, [knowledgeId, request]) =>
    isUuid(knowledgeId) && isKnowledgeUpdateRequest(request) ? c.editKnowledge(ws, knowledgeId, request) : invalidAppRequest())
  handleApp("archiveKnowledge", 4, (c, ws, [knowledgeId, expectedVersion, requestId]) =>
    isUuid(knowledgeId) && isPositiveSafeInteger(expectedVersion) && isUuid(requestId) ? c.archiveKnowledge(ws, knowledgeId, expectedVersion, requestId) : invalidAppRequest())
  handleApp("createKnowledgeProposal", 2, (c, ws, [request]) => c.createKnowledgeProposal(ws, request as import("@workbench/collaboration-client/types").KnowledgeProposalCreateRequest))
  handleApp("listKnowledgeProposals", 4, (c, ws, [view, status, afterId]) => c.listKnowledgeProposals(ws, view as "mine" | "review", status as string | null, afterId as string | null))
  handleApp("readKnowledgeProposal", 3, (c, ws, [proposalId, afterId]) => c.readKnowledgeProposal(ws, proposalId as string, afterId as string | null))
  handleApp("editKnowledgeProposal", 3, (c, ws, [proposalId, request]) => c.editKnowledgeProposal(ws, proposalId as string, request as import("@workbench/collaboration-client/types").KnowledgeProposalUpdateRequest))
  handleApp("submitKnowledgeProposal", 3, (c, ws, [proposalId, request]) => c.submitKnowledgeProposal(ws, proposalId as string, request as import("@workbench/collaboration-client/types").KnowledgeProposalActionRequest))
  handleApp("withdrawKnowledgeProposal", 3, (c, ws, [proposalId, request]) => c.withdrawKnowledgeProposal(ws, proposalId as string, request as import("@workbench/collaboration-client/types").KnowledgeProposalActionRequest))
  handleApp("reviewKnowledgeProposal", 3, (c, ws, [proposalId, request]) => c.reviewKnowledgeProposal(ws, proposalId as string, request as import("@workbench/collaboration-client/types").KnowledgeProposalReviewRequest))
  handleApp("readKnowledgeFeedback", 3, (c, ws, [knowledgeId, versionId]) => c.readKnowledgeFeedback(ws, knowledgeId as string, versionId as string))
  handleApp("setKnowledgeFeedback", 4, (c, ws, [knowledgeId, versionId, request]) => c.setKnowledgeFeedback(ws, knowledgeId as string, versionId as string, request as import("@workbench/collaboration-client/types").KnowledgeFeedbackRequest))
  handleApp("listKnowledgeReviews", 2, (c, ws, [afterId]) => c.listKnowledgeReviews(ws, afterId as string | null))
  handleApp("readKnowledgeReview", 3, (c, ws, [knowledgeId, afterId]) => c.readKnowledgeReview(ws, knowledgeId as string, afterId as string | null))
  handleApp("confirmKnowledgeReview", 3, (c, ws, [knowledgeId, request]) => c.confirmKnowledgeReview(ws, knowledgeId as string, request as import("@workbench/collaboration-client/types").KnowledgeReviewRequest))

  handleApp("listKnowledgeVersions", 3, (c, ws, [knowledgeId, afterId]) =>
    isUuid(knowledgeId) && isNullableUuid(afterId) ? c.listKnowledgeVersions(ws, knowledgeId, afterId) : invalidAppRequest())
  handleApp("readKnowledgeVersion", 3, (c, ws, [knowledgeId, versionId]) =>
    isUuid(knowledgeId) && isUuid(versionId) ? c.readKnowledgeVersion(ws, knowledgeId, versionId) : invalidAppRequest())

  ipc.handle("workbench:project-conversations:list", 3, (workspaceId, projectId, query) =>
    isUuid(workspaceId) && isUuid(projectId) && isConversationQuery(query)
      ? identity.withWorkspace(workspaceId, c => c.listProjectConversations(workspaceId, projectId, query), { publishConnectionError: false })
      : formatIpcError("INVALID_REQUEST", "项目会话列表参数无效。"))
  ipc.handle("workbench:project-conversations:register", 3, (workspaceId, projectId, request) =>
    isUuid(workspaceId) && isUuid(projectId) && isConversationRegisterRequest(request)
      ? identity.withWorkspace(workspaceId, c => c.registerProjectConversation(workspaceId, projectId, request), { publishConnectionError: false })
      : formatIpcError("INVALID_REQUEST", "项目会话登记参数无效。"))
  ipc.handle("workbench:project-conversations:get", 3, (workspaceId, projectId, conversationId) =>
    isUuid(workspaceId) && isUuid(projectId) && isUuid(conversationId)
      ? identity.withWorkspace(workspaceId, c => c.getProjectConversation(workspaceId, projectId, conversationId), { publishConnectionError: false })
      : formatIpcError("INVALID_REQUEST", "项目会话标识无效。"))
  ipc.handle("workbench:project-conversations:history", 5, (workspaceId, projectId, conversationId, afterSequence, limit) =>
    isUuid(workspaceId) && isUuid(projectId) && isUuid(conversationId)
    && isNonNegativeSafeInteger(afterSequence)
    && isHistoryLimit(limit)
      ? identity.withWorkspace(workspaceId, c => c.readProjectConversationHistory(workspaceId, projectId, conversationId, afterSequence, limit), { publishConnectionError: false })
      : formatIpcError("INVALID_REQUEST", "项目会话历史参数无效。"))
  ipc.handle("workbench:project-conversations:stop-sharing", 3, (workspaceId, projectId, conversationId) =>
    isUuid(workspaceId) && isUuid(projectId) && isUuid(conversationId)
      ? identity.withWorkspace(workspaceId, c => c.stopProjectConversationSharing(workspaceId, projectId, conversationId), { publishConnectionError: false })
      : formatIpcError("INVALID_REQUEST", "停止共享参数无效。"))

  ipc.handle("workbench:local-directory:bind", 4, (workspaceId, projectId, conversationKey, directoryPath) =>
    isNullableUuid(workspaceId) && isNullableUuid(projectId) && (projectId === null || workspaceId !== null)
    && isNonEmptyString(conversationKey, 128) && isNonEmptyString(directoryPath, 4096)
      ? localDirectory.bindDirectory(workspaceId, projectId, conversationKey, directoryPath)
      : formatIpcError("INVALID_REQUEST", "本机工作目录绑定参数无效。"))
  ipc.handle("workbench:local-directory:read", 4, (workspaceId, projectId, conversationKey, action) =>
    isNullableUuid(workspaceId) && isNullableUuid(projectId) && (projectId === null || workspaceId !== null)
    && isNonEmptyString(conversationKey, 128) && isProjectReadAction(action)
      ? localDirectory.readDirectory(workspaceId, projectId, conversationKey, action)
      : formatIpcError("INVALID_REQUEST", "本机工作目录读取参数无效。"))

  ipc.handleRaw("personal:load", 1, key => personal.load(key), () => ({ ok: false, message: "无法读取个人视图。" }))
  ipc.handleRaw("personal:save", 3, (key, revision, value) => personal.save(key, revision, value), () => ({ ok: false, message: "无法保存个人视图。" }))
  ipc.handleRaw("personal:rename-conversation", 2, (key, title) => personal.renameConversation(key, title),
    () => ({ ok: false, message: "无法保存会话标题。" }))

  const contents = window.webContents
  let rendererReady = false
  const closeCoordinator = createWindowCloseCoordinator({
    createRequestId: randomUUID,
    isWindowDestroyed: () => window.isDestroyed(),
    isRendererReachable: () => isRendererReachable(window),
    isRendererReady: () => rendererReady,
    isQuitting: () => closeOptions?.isQuitting?.() ?? false,
    isSignalQuit: () => closeOptions?.isSignalQuit?.() ?? false,
    sendPrepareClose: request => safeSendToWindow(window, "personal:prepare-close", request),
    flushPersonal: () => personal.flush(),
    disposeResources: async () => {
      let firstError: unknown
      try { await knowledgeDrafts.dispose() } catch (error) { firstError = error }
      try { await execution.dispose() } catch (error) { firstError ??= error }
      if (firstError !== undefined) throw firstError
    },
    allowAndClose: force => {
      if (window.isDestroyed()) return
      if (force) window.destroy()
      else window.close()
    },
    onCloseAborted,
    onFailure: async context => {
      if (window.isDestroyed()) return "force-close"
      const actionLabel = context.quitting ? "仍然退出" : "仍然关闭"
      const message = context.reason === "execution-dispose-failed"
        ? "本机 Agent 未确认停止"
        : context.reason === "renderer-timeout"
          ? "页面未响应"
          : "个人视图未保存"
      const detail = context.reason === "execution-dispose-failed"
        ? (context.rendererUnavailable
            ? "页面已失效，主进程已尝试保存已接收的个人视图，但本机 Agent 尚未确认停止。你可以稍后再试，或直接强制关闭。"
            : "个人视图已保存，但本机 Agent 尚未确认停止。你可以取消后稍后再试，或直接强制关闭。")
        : context.reason === "renderer-timeout"
          ? (context.mainFlushed
              ? "等待页面保存回执超时。主进程已落盘此前接收的个人视图，未发送的界面草稿可能丢失。"
              : "等待页面保存回执超时，且主进程落盘个人视图失败。你可以取消后检查应用数据目录，或直接强制关闭。")
          : context.rendererUnavailable
            ? "页面已失效，且主进程落盘已接收的个人视图失败。你可以取消后检查应用数据目录，或直接强制关闭。"
            : "请检查应用数据目录后重试；如确需立即离开，可选择直接关闭（未保存的更改可能丢失）。"
      const { response } = await dialog.showMessageBox(window, {
        type: "warning",
        message,
        detail,
        buttons: ["取消", actionLabel],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      return response === 1 ? "force-close" : "abort"
    },
  })
  const markReady = () => { rendererReady = true }
  const markUnavailableForClose = () => {
    rendererReady = false
    closeCoordinator.handleRendererUnavailable()
  }
  const onCloseNavigation = (details: Electron.WebContentsDidStartNavigationEventParams) => {
    if (details.isMainFrame && !details.isSameDocument) markUnavailableForClose()
  }
  const onCloseFailLoad = (_event: unknown, errorCode: number, _desc: string, _url: string, isMainFrame: boolean) => {
    if (isMainFrame && errorCode !== -3) markUnavailableForClose()
  }
  contents.on("dom-ready", markReady)
  contents.on("did-finish-load", markReady)
  contents.on("did-start-navigation", onCloseNavigation)
  contents.on("render-process-gone", markUnavailableForClose)
  contents.on("did-fail-load", onCloseFailLoad)
  window.on("close", event => {
    closeCoordinator.handleClose(() => event.preventDefault())
  })
  ipc.handleRaw("personal:close-ready", 2, (request, ready) => closeCoordinator.handleCloseReady(request, ready), () => undefined)

  window.once("closed", () => {
    closeCoordinator.dispose()
    if (!contents.isDestroyed()) {
      contents.removeListener("dom-ready", markReady)
      contents.removeListener("did-finish-load", markReady)
      contents.removeListener("did-start-navigation", onCloseNavigation)
      contents.removeListener("render-process-gone", markUnavailableForClose)
      contents.removeListener("did-fail-load", onCloseFailLoad)
    }
    unbindKnowledgeDrafts()
    void knowledgeDrafts.dispose().catch(()=>{})
    taskDelivery.dispose()
    unwatchSearch()
    void search.dispose().catch(() => {})
    unbindContext()
    void context.dispose().catch(() => {})
    void execution.dispose().catch(() => {})
    unsubscribe()
    unbindExecution()
    unbindLocalConversations()
    unbindWorkspace()
    unbindOrganization()
    unbindProjectUpdates()
    unbindInbox()
    unbindAttachments()
    unbindTeamAssets()
    deepLinkBroker?.setSignedIn(false)
    identity.dispose()
    ipc.dispose()
  })
  return {
    captureDirectorySelection: execution.captureDirectorySelection,
    captureAttachmentSelections: execution.captureAttachmentSelections,
  }
}
