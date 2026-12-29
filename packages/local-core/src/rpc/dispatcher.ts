/**
 * 【功能定义】统一个人工作台 RPC 分发器：接收 `PersonalRpcMethod` 与原始入参，
 *           执行严格结构化校验后路由至 `auth` / `localConversations` / `localExecution` / `localDirectory` / `personal` / `fsBrowser`。
 * 【协作边界】传输无关（供 Web HTTP Server 与桌面端共用），所有业务错误转为可序列化的 `LocalResult` 或 `PersonalResult`。
 */
import { stat } from "node:fs/promises"
import type { LocalAcpElicitationAnswer } from "@workbench/acp-runtime"
import {
  isLocalReferenceInput,
  isSteerText,
  localError,
  MAX_DRAFT_IMAGES,
  MAX_SINGLE_IMAGE_BYTES,
  parseFixedReference,
  SUPPORTED_DRAFT_IMAGE_MIME_TYPES,
  type CodeCheckpointAction,
  type CreateLocalConversationInput,
  type DraftImage,
  type DraftImageInput,
  type ForkLocalConversationInput,
  type LocalConversationsListFilter,
  type LocalDirectoryHost,
  type LocalExecutionScope,
  type LocalFsBrowserHost,
  type LocalIdentityProvider,
  type LocalResult,
  type LocalSteerInput,
  type MarkLocalConversationPublishedInput,
  type PersonalAuthPort,
  type PersonalKey,
  type PersonalResult,
  type PersonalRpcMethod,
  type PersonalRpcMethodMap,
  type PersonalValue,
  type ProjectReadAction,
  type PromptQueueAction,
  type QueuedPrompt,
  type UpdateLocalConversationBindingPatch,
} from "../contracts/index.js"
import type { LocalExecutionCoordinator, LocalExecutionUploadPort } from "../execution/local-execution-coordinator.js"
import type { LocalConversationStore } from "../storage/local-conversation-store.js"
import { MAX_ATTACHMENTS } from "../storage/local-directory-grants.js"
import type { PersonalStore } from "../storage/personal-store.js"
import type { LocalTraceService } from "../trace/service.js"

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const USER_ID_PATTERN = /^[0-9a-f]{32}$/
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/
const PROVIDER_ID_PATTERN = /^[a-z0-9_-]{1,64}$/i
const IMAGE_ID_PATTERN = /^(?:pending|sent)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SUPPORTED_IMAGE_MIME_SET = new Set<string>(SUPPORTED_DRAFT_IMAGE_MIME_TYPES)

const isUuid = (value: unknown): value is string => typeof value === "string" && UUID_PATTERN.test(value)
const isNullableUuid = (value: unknown): value is string | null => value === null || isUuid(value)
const isUserId = (value: unknown): value is string => typeof value === "string" && USER_ID_PATTERN.test(value)
const hasNoControlChars = (value: string): boolean => !CONTROL_CHAR_PATTERN.test(value)
const isNonEmptyString = (value: unknown, maxLength = 4096): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= maxLength
const isNonControlString = (value: unknown, maxLength = 4096): value is string =>
  isNonEmptyString(value, maxLength) && hasNoControlChars(value)
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const isNonNegativeSafeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

function isLocalExecutionScope(value: unknown): value is LocalExecutionScope {
  if (!isPlainObject(value) || !isUserId(value.accountId) || !isUuid(value.conversationId)) return false
  const validWs = value.workspaceId === null || isUuid(value.workspaceId)
  const validProj = value.projectId === null || isUuid(value.projectId)
  if (!validWs || !validProj) return false
  return value.projectId === null || value.workspaceId !== null
}

function isListFilter(value: unknown): value is LocalConversationsListFilter | undefined {
  if (value === undefined) return true
  if (!isPlainObject(value)) return false
  if (Object.keys(value).some(key => key !== "workspaceId" && key !== "includePublished")) return false
  if (value.workspaceId !== undefined && !isNullableUuid(value.workspaceId)) return false
  if (value.includePublished !== undefined && typeof value.includePublished !== "boolean") return false
  return true
}

function isCreateInput(value: unknown): value is CreateLocalConversationInput {
  if (!isPlainObject(value)) return false
  if (Object.keys(value).some(key =>
    key !== "conversationId" && key !== "workspaceId" && key !== "title" && key !== "directoryPath" && key !== "providerId")) {
    return false
  }
  if (!isNullableUuid(value.workspaceId)) return false
  if (value.conversationId !== undefined && !isUuid(value.conversationId)) return false
  if (value.title !== undefined && (typeof value.title !== "string" || value.title.length > 256)) return false
  if (value.directoryPath !== undefined && value.directoryPath !== null && (typeof value.directoryPath !== "string" || value.directoryPath.length > 4096)) {
    return false
  }
  if (value.providerId !== undefined && value.providerId !== null && (typeof value.providerId !== "string" || value.providerId.length > 64)) {
    return false
  }
  return true
}

function isBindingPatch(value: unknown): value is UpdateLocalConversationBindingPatch {
  if (!isPlainObject(value)) return false
  if (Object.keys(value).some(key =>
    key !== "directoryPath" && key !== "providerId" && key !== "nativeSessionId" && key !== "status")) {
    return false
  }
  if (value.directoryPath !== undefined && value.directoryPath !== null && (typeof value.directoryPath !== "string" || value.directoryPath.length > 4096)) {
    return false
  }
  if (value.providerId !== undefined && value.providerId !== null && (typeof value.providerId !== "string" || value.providerId.length > 64)) {
    return false
  }
  if (value.nativeSessionId !== undefined && value.nativeSessionId !== null && (typeof value.nativeSessionId !== "string" || value.nativeSessionId.length > 256 || !hasNoControlChars(value.nativeSessionId))) {
    return false
  }
  if (value.status !== undefined && (typeof value.status !== "string" || !["idle", "running", "waiting_approval", "error"].includes(value.status))) {
    return false
  }
  return true
}

function isForkConversationInput(value: unknown): value is ForkLocalConversationInput {
  if (!isPlainObject(value)) return false
  if (Object.keys(value).some(key => key !== "sourceConversationId" && key !== "turnId" && key !== "targetConversationId")) {
    return false
  }
  return isUuid(value.sourceConversationId)
    && isUuid(value.targetConversationId)
    && isNonControlString(value.turnId, 128)
}

function isMarkPublishedInput(value: unknown): value is MarkLocalConversationPublishedInput {
  if (!isPlainObject(value)) return false
  if (Object.keys(value).some(key =>
    key !== "workspaceId"
    && key !== "projectId"
    && key !== "shareMode"
    && key !== "syncedSequence"
    && key !== "historyFromTurnIndex")) {
    return false
  }
  if (!isUuid(value.workspaceId) || !isUuid(value.projectId)) return false
  if (value.shareMode !== "full" && value.shareMode !== "summary_only") return false
  if (value.syncedSequence !== undefined && !isNonNegativeSafeInteger(value.syncedSequence)) return false
  if (value.historyFromTurnIndex !== undefined && !isNonNegativeSafeInteger(value.historyFromTurnIndex)) return false
  return true
}

function isCheckpointAction(value: unknown): value is CodeCheckpointAction {
  if (!isPlainObject(value)) return false
  const keys = Object.keys(value).sort().join(",")
  if (value.kind === "history") return keys === "kind"
  if (value.kind === "restore") return keys === "kind,token" && isUuid(value.token)
  if (!isUuid(value.turnId)) return false
  if (value.kind === "changes") return keys === "kind,turnId"
  if (value.kind === "diff") return keys === "kind,path,turnId"
    && typeof value.path === "string" && value.path.length > 0 && value.path.length <= 4096 && !value.path.includes("\0")
  return value.kind === "preview" && (value.target === "guard"
    ? keys === "guardId,kind,target,turnId" && isUuid(value.guardId)
    : keys === "kind,target,turnId" && (value.target === "base" || value.target === "post"))
}

function isValidAttachments(value: unknown): value is string[] | undefined {
  if (value === undefined) return true
  return Array.isArray(value)
    && value.length <= MAX_ATTACHMENTS
    && value.every(item => typeof item === "string" && item.length > 0 && item.length <= 1024 && hasNoControlChars(item))
}

function isValidDraftImage(value: unknown): value is DraftImage {
  if (!isPlainObject(value)) return false
  const keys = Object.keys(value)
  if (!keys.every(key => key === "id" || key === "name" || key === "mimeType" || key === "sizeBytes" || key === "width" || key === "height")) {
    return false
  }
  return typeof value.id === "string" && IMAGE_ID_PATTERN.test(value.id)
    && typeof value.name === "string" && value.name.length >= 1 && value.name.length <= 128 && hasNoControlChars(value.name)
    && typeof value.mimeType === "string" && SUPPORTED_IMAGE_MIME_SET.has(value.mimeType)
    && typeof value.sizeBytes === "number" && Number.isSafeInteger(value.sizeBytes) && value.sizeBytes >= 1 && value.sizeBytes <= MAX_SINGLE_IMAGE_BYTES
    && (value.width === undefined || (typeof value.width === "number" && Number.isSafeInteger(value.width) && value.width >= 1 && value.width <= 65_536))
    && (value.height === undefined || (typeof value.height === "number" && Number.isSafeInteger(value.height) && value.height >= 1 && value.height <= 65_536))
}

function isValidDraftImages(value: unknown): value is DraftImage[] | undefined {
  if (value === undefined) return true
  return Array.isArray(value)
    && value.length <= MAX_DRAFT_IMAGES
    && value.every(isValidDraftImage)
}

function isStageImageInput(value: unknown): value is DraftImageInput {
  if (!isPlainObject(value)) return false
  if (!Object.keys(value).every(key => key === "bytes" || key === "mimeType" || key === "name" || key === "width" || key === "height")) {
    return false
  }
  if (!(value.bytes instanceof Uint8Array)) return false
  if (value.bytes.byteLength < 1 || value.bytes.byteLength > MAX_SINGLE_IMAGE_BYTES) return false
  if (typeof value.mimeType !== "string" || !SUPPORTED_IMAGE_MIME_SET.has(value.mimeType.toLowerCase())) return false
  if (value.name !== undefined && (typeof value.name !== "string" || value.name.length > 256 || !hasNoControlChars(value.name))) return false
  if (value.width !== undefined && (typeof value.width !== "number" || !Number.isSafeInteger(value.width) || value.width < 1 || value.width > 65_536)) return false
  if (value.height !== undefined && (typeof value.height !== "number" || !Number.isSafeInteger(value.height) || value.height < 1 || value.height > 65_536)) return false
  return true
}

function isPromptText(value: unknown): value is string {
  return typeof value === "string" && value.length <= 16_384 && Buffer.byteLength(value, "utf8") <= 32_768
}

function isSteerInput(value: unknown): value is LocalSteerInput {
  if (!isPlainObject(value) || !isUuid(value.requestId)) return false
  const keys = Object.keys(value).sort().join(",")
  return value.kind === "queued" ? keys === "kind,requestId"
    : value.kind === "draft" && keys === "kind,requestId,text" && isPromptText(value.text) && isSteerText(value.text)
}

function isPromptContent(text: unknown, referenceIds: unknown, attachments: unknown, images?: unknown): boolean {
  return isPromptText(text) && Array.isArray(referenceIds) && referenceIds.length <= 2000
    && referenceIds.every(id => parseFixedReference(id) !== null) && isValidAttachments(attachments) && isValidDraftImages(images)
    && Boolean(text.trim() || referenceIds.length || attachments?.length || (Array.isArray(images) && images.length > 0))
}

function isQueuedPrompt(item: unknown): item is QueuedPrompt {
  if (!isPlainObject(item)) return false
  const keys = Object.keys(item).sort().join(",")
  if (keys !== "attachments,referenceIds,requestId,text" && keys !== "attachments,images,referenceIds,requestId,text") return false
  return isUuid(item.requestId) && Array.isArray(item.attachments) && isPromptContent(item.text, item.referenceIds, item.attachments, item.images)
}

function isPromptQueueAction(value: unknown): value is PromptQueueAction {
  if (!isPlainObject(value)) return false
  const keys = Object.keys(value).sort().join(",")
  switch (value.kind) {
    case "read": return keys === "kind"
    case "add": return keys === "bindingId,item,kind" && isUuid(value.bindingId) && isQueuedPrompt(value.item)
    case "resume": return keys === "bindingId,kind" && isUuid(value.bindingId)
    case "remove": return keys === "kind,requestId" && isUuid(value.requestId)
    case "edit": return keys === "kind,requestId,text" && isUuid(value.requestId) && isPromptText(value.text)
    default: return false
  }
}

function isValidElicitationValue(value: unknown): boolean {
  if (typeof value === "string") return value.length <= 32_768
  if (typeof value === "number") return Number.isFinite(value)
  if (typeof value === "boolean") return true
  if (Array.isArray(value)) return value.length <= 200 && value.every(item => typeof item === "string" && item.length <= 4096)
  return false
}

function isValidElicitationAnswer(value: unknown): value is LocalAcpElicitationAnswer {
  if (!isPlainObject(value) || typeof value.action !== "string") return false
  if (value.action === "decline" || value.action === "cancel") {
    return Object.keys(value).every(key => key === "action" || (key === "content" && value.content === undefined))
  }
  if (value.action !== "accept") return false
  if (!Object.keys(value).every(key => key === "action" || key === "content")) return false
  if (value.content === undefined) return true
  if (!isPlainObject(value.content)) return false
  const entries = Object.entries(value.content)
  if (entries.length > 200) return false
  return entries.every(([key, val]) => key.length > 0 && key.length <= 256 && isValidElicitationValue(val))
}

function isProjectReadAction(value: unknown): value is ProjectReadAction {
  if (!isPlainObject(value) || typeof value.kind !== "string") return false
  const keys = Object.keys(value)
  switch (value.kind) {
    case "listDirectory":
      return keys.every(k => k === "kind" || k === "directory" || k === "cursor")
        && typeof value.directory === "string" && value.directory.length <= 4096
        && (value.cursor === undefined || (typeof value.cursor === "string" && value.cursor.length <= 4096))
    case "searchCandidates":
      return keys.every(k => k === "kind" || k === "directory" || k === "query" || k === "limit")
        && typeof value.directory === "string" && value.directory.length <= 4096
        && typeof value.query === "string" && value.query.length <= 512
        && (value.limit === undefined || (typeof value.limit === "number" && Number.isSafeInteger(value.limit) && value.limit >= 1 && value.limit <= 500))
    case "readPreview":
      return keys.every(k => k === "kind" || k === "path")
        && typeof value.path === "string" && value.path.length > 0 && value.path.length <= 4096
    case "gitStatus":
      return keys.length === 1
    case "gitDiff":
      return keys.every(k => k === "kind" || k === "snapshot" || k === "path")
        && typeof value.snapshot === "string" && value.snapshot.length <= 256
        && typeof value.path === "string" && value.path.length > 0 && value.path.length <= 4096
    default:
      return false
  }
}

export interface PersonalRpcDependencies {
  readonly auth: PersonalAuthPort
  readonly identity: LocalIdentityProvider
  readonly localConversations: LocalConversationStore
  readonly localExecution: LocalExecutionCoordinator
  readonly localDirectory: LocalDirectoryHost
  readonly personal: PersonalStore
  readonly fsBrowser?: LocalFsBrowserHost
  readonly trace?: LocalTraceService
  readonly uploads?: LocalExecutionUploadPort | null
  readonly revealPath?: (path: string) => Promise<string>
}

export type PersonalRpcDispatcher = <M extends PersonalRpcMethod>(
  method: M,
  params: unknown,
) => Promise<PersonalRpcMethodMap[M]["result"]>

/** 创建个人工作台唯一服务端 RPC 路由器；所有入参在分发边界严格校验。 */
export function createPersonalRpcDispatcher(deps: PersonalRpcDependencies): PersonalRpcDispatcher {
  const { auth, identity, localConversations, localExecution, localDirectory, personal, fsBrowser, trace, uploads, revealPath } = deps
  const accountId = () => identity.personalIdentity()?.accountId ?? null
  const requireLogin = () => localError("AUTHENTICATION_REQUIRED", "请先登录后再执行该操作。")

  return (async (method: PersonalRpcMethod, rawParams: unknown) => {
    const params = (rawParams === undefined ? {} : rawParams) as Record<string, unknown>
    if (rawParams !== undefined && !isPlainObject(rawParams)) {
      return method.startsWith("personal.")
        ? ({ ok: false, message: "请求参数无效。" } satisfies PersonalResult<never>)
        : localError("INVALID_REQUEST", "请求参数无效。")
    }

    switch (method) {
      case "auth.getState":
        return auth.getState()
      case "auth.refreshIdentity":
        return auth.refreshIdentity()
      case "auth.listDemoUsers":
        return auth.listDemoUsers ? auth.listDemoUsers() : localError("SERVICE_UNAVAILABLE", "当前环境不支持演示账号列表。")
      case "auth.signIn":
        return isNonControlString(params.userNo, 128)
          ? auth.signIn(params.userNo)
          : localError("INVALID_REQUEST", "账号标识无效。")
      case "auth.signOut":
        return auth.signOut()

      case "localConversations.createLocalReference": {
        const id = accountId()
        if (!id) return requireLogin()
        return isLocalReferenceInput(params.input)
          ? localConversations.createLocalReference(id, params.input)
          : localError("INVALID_REQUEST", "本机材料选区无效。")
      }
      case "localConversations.readLocalReference": {
        const id = accountId()
        if (!id) return requireLogin()
        return typeof params.referenceId === "string" && parseFixedReference(params.referenceId)?.kind === "local"
          ? localConversations.readLocalReference(id, params.referenceId)
          : localError("INVALID_REQUEST", "本机引用标识无效。")
      }
      case "localConversations.list": {
        const id = accountId()
        if (!id) return requireLogin()
        return isListFilter(params.filter)
          ? localConversations.list(id, params.filter)
          : localError("INVALID_REQUEST", "本机会话列表筛选参数无效。")
      }
      case "localConversations.get": {
        const id = accountId()
        if (!id) return requireLogin()
        return isUuid(params.conversationId)
          ? localConversations.get(id, params.conversationId)
          : localError("INVALID_REQUEST", "本机会话标识无效。")
      }
      case "localConversations.create": {
        const id = accountId()
        if (!id) return requireLogin()
        return isCreateInput(params.input)
          ? localConversations.create(id, params.input)
          : localError("INVALID_REQUEST", "创建本机会话参数无效。")
      }
      case "localConversations.forkFromTurn": {
        const id = accountId()
        if (!id) return requireLogin()
        return isForkConversationInput(params.input)
          ? localExecution.forkConversation(params.input)
          : localError("INVALID_REQUEST", "分叉本机会话参数无效。")
      }
      case "localConversations.rename": {
        const id = accountId()
        if (!id) return requireLogin()
        return isUuid(params.conversationId) && typeof params.title === "string"
          ? localConversations.rename(id, params.conversationId, params.title)
          : localError("INVALID_REQUEST", "会话标题参数无效。")
      }
      case "localConversations.updateWorkspace": {
        const id = accountId()
        if (!id) return requireLogin()
        return isUuid(params.conversationId) && isNullableUuid(params.workspaceId)
          ? localConversations.updateWorkspace(id, params.conversationId, params.workspaceId)
          : localError("INVALID_REQUEST", "团队上下文参数无效。")
      }
      case "localConversations.updateBinding": {
        const id = accountId()
        if (!id) return requireLogin()
        return isUuid(params.conversationId) && isBindingPatch(params.patch)
          ? localConversations.updateBinding(id, params.conversationId, params.patch)
          : localError("INVALID_REQUEST", "会话绑定参数无效。")
      }
      case "localConversations.markPublished": {
        const id = accountId()
        if (!id) return requireLogin()
        if (!isUuid(params.conversationId) || !isMarkPublishedInput(params.binding)) {
          return localError("INVALID_REQUEST", "会话发布绑定参数无效。")
        }
        return localConversations.markPublished(id, params.conversationId, params.binding)
      }
      case "localConversations.markSharingStopped": {
        const id = accountId()
        if (!id) return requireLogin()
        if (!isUuid(params.conversationId) || (params.stoppedAtMs !== undefined && (typeof params.stoppedAtMs !== "number" || !Number.isFinite(params.stoppedAtMs) || params.stoppedAtMs < 0))) {
          return localError("INVALID_REQUEST", "停止共享参数无效。")
        }
        const result = await localConversations.markSharingStopped(id, params.conversationId, params.stoppedAtMs)
        if (result.ok && result.value.workspaceId && result.value.projectId && uploads?.cancelConversation) {
          await uploads.cancelConversation({
            accountId: id,
            workspaceId: result.value.workspaceId,
            projectId: result.value.projectId,
            conversationId: params.conversationId,
          }).catch(() => {})
        }
        return result
      }
      case "localConversations.setArchived": {
        const id = accountId()
        if (!id) return requireLogin()
        if (!isUuid(params.conversationId) || typeof params.archived !== "boolean") {
          return localError("INVALID_REQUEST", "会话归档参数无效。")
        }
        const existing = await localConversations.getRecord(id, params.conversationId).catch(() => null)
        if (params.archived && existing && localExecution.hasActiveTurn(id, params.conversationId)) {
          return localError("EXECUTION_STATE_CONFLICT", "会话正在运行，请先停止后再归档。")
        }
        return localConversations.setArchived(id, params.conversationId, params.archived)
      }
      case "localConversations.setPinned": {
        const id = accountId()
        if (!id) return requireLogin()
        return isUuid(params.conversationId) && typeof params.pinned === "boolean"
          ? localConversations.setPinned(id, params.conversationId, params.pinned)
          : localError("INVALID_REQUEST", "会话置顶参数无效。")
      }
      case "localConversations.revealDirectory": {
        const id = accountId()
        if (!id) return requireLogin()
        if (!isUuid(params.conversationId)) return localError("INVALID_REQUEST", "本机会话标识无效。")
        const record = await localConversations.getRecord(id, params.conversationId).catch(() => null)
        if (!record) return localError("RESOURCE_NOT_FOUND", "本机会话不存在。")
        if (record.directoryPath === null) return localError("INVALID_REQUEST", "该会话尚未绑定目录。")
        const stats = await stat(record.directoryPath).catch(() => null)
        if (!stats?.isDirectory()) return localError("RESOURCE_NOT_FOUND", "目录不存在或已被移动。")
        if (!revealPath) return localError("INTERNAL_ERROR", "当前环境不支持直接打开系统文件管理器。")
        try {
          const failure = await revealPath(record.directoryPath)
          return failure ? localError("INTERNAL_ERROR", "无法打开该目录。") : { ok: true, value: null }
        } catch {
          return localError("INTERNAL_ERROR", "无法打开该目录。")
        }
      }
      case "localConversations.remove": {
        const id = accountId()
        if (!id) return requireLogin()
        if (!isUuid(params.conversationId)) return localError("INVALID_REQUEST", "本机会话标识无效。")
        const existing = await localConversations.getRecord(id, params.conversationId).catch(() => null)
        if (existing && localExecution.hasActiveTurn(id, params.conversationId)) {
          return localError("EXECUTION_STATE_CONFLICT", "会话正在运行，请先停止后再删除。")
        }
        const result = await localConversations.remove(id, params.conversationId)
        if (result.ok) {
          await localExecution.forgetConversation(id, params.conversationId).catch(() => {})
          await personal.removeConversation(id, params.conversationId).catch(() => {})
          if (existing?.workspaceId && existing.projectId && uploads?.cancelConversation) {
            await uploads.cancelConversation({
              accountId: id,
              workspaceId: existing.workspaceId,
              projectId: existing.projectId,
              conversationId: params.conversationId,
            }).catch(() => {})
          }
        }
        return result
      }

      case "localExecution.listProviders":
        return localExecution.listProviders()
      case "localExecution.inspectRuntime": {
        const id = accountId()
        if (!id) return requireLogin()
        if (params.scope !== undefined && params.scope !== null && !isLocalExecutionScope(params.scope)) {
          return localError("INVALID_REQUEST", "运行态查询会话作用域无效。")
        }
        return localExecution.inspectRuntime((params.scope as LocalExecutionScope | null | undefined) ?? null)
      }
      case "localExecution.authorizeDirectory": {
        const id = accountId()
        if (!id) return requireLogin()
        if (!isNonControlString(params.path, 4096)) {
          return localError("PROJECT_PATH_INVALID", "请选择有效的工作目录路径。")
        }
        try {
          const capture = localExecution.captureDirectorySelection()
          await capture(params.path)
          return { ok: true, value: params.path }
        } catch (error) {
          return localError("PROJECT_PATH_INVALID", error instanceof Error ? error.message : "目录授权失败。")
        }
      }
      case "localExecution.authorizeAttachments": {
        const id = accountId()
        if (!id) return requireLogin()
        if (!Array.isArray(params.paths)
          || params.paths.length > MAX_ATTACHMENTS
          || !params.paths.every(item => isNonControlString(item, 1024))
          || (params.kind !== "file" && params.kind !== "directory")) {
          return localError("INVALID_REQUEST", "附件授权参数无效。")
        }
        const capture = localExecution.captureAttachmentSelections(params.kind)
        return { ok: true, value: await capture(params.paths) }
      }
      case "localExecution.promptQueue":
        return isLocalExecutionScope(params.scope) && isPromptQueueAction(params.action)
          ? localExecution.promptQueue(params.scope, params.action)
          : localError("INVALID_REQUEST", "待发消息或队列操作无效。")
      case "localExecution.steer":
        return isLocalExecutionScope(params.scope) && isUuid(params.bindingId) && isUuid(params.turnId) && isSteerInput(params.input)
          ? localExecution.steer(params.scope, params.bindingId, params.turnId, params.input)
          : localError("INVALID_REQUEST", "追发仅支持普通文本。")
      case "localExecution.prepare":
        return isLocalExecutionScope(params.scope)
          && isNonControlString(params.directory, 4096)
          && (params.providerId === undefined || params.providerId === null || (typeof params.providerId === "string" && PROVIDER_ID_PATTERN.test(params.providerId)))
          ? localExecution.prepare(params.scope, params.directory, typeof params.providerId === "string" ? params.providerId : undefined)
          : { ...localError("INVALID_REQUEST", "本机会话、目录或 Agent 类型参数无效。"), directoryStatus: "unavailable" }
      case "localExecution.confirmDirectory":
        return isLocalExecutionScope(params.scope)
          ? localExecution.confirmDirectory(params.scope)
          : localError("INVALID_REQUEST", "本机会话参数无效。")
      case "localExecution.stageImage":
        return isLocalExecutionScope(params.scope) && isStageImageInput(params.input)
          ? localExecution.stageImage(params.scope, params.input)
          : localError("INVALID_REQUEST", "图片参数无效或超出大小限制。")
      case "localExecution.readImage":
        return isLocalExecutionScope(params.scope) && typeof params.imageId === "string" && IMAGE_ID_PATTERN.test(params.imageId)
          ? localExecution.readImage(params.scope, params.imageId)
          : localError("INVALID_REQUEST", "图片标识无效。")
      case "localExecution.removeStagedImage":
        return isLocalExecutionScope(params.scope) && typeof params.imageId === "string" && IMAGE_ID_PATTERN.test(params.imageId)
          ? localExecution.removeStagedImage(params.scope, params.imageId)
          : localError("INVALID_REQUEST", "图片标识无效。")
      case "localExecution.send":
        return isLocalExecutionScope(params.scope) && isUuid(params.bindingId) && isUuid(params.requestId)
          && isPromptContent(params.text, params.referenceIds ?? [], params.attachments, params.images)
          ? localExecution.send(
              params.scope,
              params.bindingId,
              params.requestId,
              params.text as string,
              (params.referenceIds as string[] | undefined) ?? [],
              (params.attachments as string[] | undefined) ?? [],
              (params.images as DraftImage[] | undefined) ?? [],
            )
          : localError("INVALID_REQUEST", "请输入有效的文本消息、固定引用、工作区文件附件或图片。")
      case "localExecution.cancel":
        return isLocalExecutionScope(params.scope) && isUuid(params.bindingId) && isUuid(params.turnId)
          ? localExecution.cancel(params.scope, params.bindingId, params.turnId)
          : localError("INVALID_REQUEST", "停止参数无效。")
      case "localExecution.answerPermission":
        return isLocalExecutionScope(params.scope) && isUuid(params.bindingId) && isUuid(params.turnId) && isUuid(params.requestId) && isNonControlString(params.optionId, 1024)
          ? localExecution.answerPermission(params.scope, params.bindingId, params.turnId, params.requestId, params.optionId)
          : localError("INVALID_REQUEST", "审批参数无效。")
      case "localExecution.setMode":
        return isLocalExecutionScope(params.scope) && isUuid(params.bindingId) && isNonControlString(params.modeId, 256)
          ? localExecution.setMode(params.scope, params.bindingId, params.modeId)
          : localError("INVALID_REQUEST", "会话模式参数无效。")
      case "localExecution.setConfigOption":
        return isLocalExecutionScope(params.scope) && isUuid(params.bindingId) && isNonControlString(params.configId, 256)
          && (typeof params.value === "boolean" || isNonControlString(params.value, 1024))
          ? localExecution.setConfigOption(params.scope, params.bindingId, params.configId, params.value)
          : localError("INVALID_REQUEST", "会话配置参数无效。")
      case "localExecution.answerElicitation":
        return isLocalExecutionScope(params.scope) && isUuid(params.bindingId) && isNonControlString(params.requestId, 256) && isValidElicitationAnswer(params.answer)
          ? localExecution.answerElicitation(params.scope, params.bindingId, params.requestId, params.answer)
          : localError("INVALID_REQUEST", "表单应答参数无效。")
      case "localExecution.codeCheckpoint":
        return isLocalExecutionScope(params.scope) && isCheckpointAction(params.action)
          ? localExecution.codeCheckpoint(params.scope, params.action)
          : localError("INVALID_REQUEST", "轮次快照参数无效。")

      case "localDirectory.bindDirectory":
        return isNullableUuid(params.workspaceId)
          && isNullableUuid(params.projectId)
          && (params.projectId === null || params.workspaceId !== null)
          && isNonControlString(params.conversationKey, 256)
          && isNonControlString(params.directoryPath, 4096)
          ? localDirectory.bindDirectory(params.workspaceId, params.projectId, params.conversationKey, params.directoryPath)
          : localError("INVALID_REQUEST", "目录绑定参数无效。")
      case "localDirectory.readDirectory":
        return isNullableUuid(params.workspaceId)
          && isNullableUuid(params.projectId)
          && (params.projectId === null || params.workspaceId !== null)
          && isNonControlString(params.conversationKey, 256)
          && isProjectReadAction(params.action)
          ? localDirectory.readDirectory(params.workspaceId, params.projectId, params.conversationKey, params.action)
          : localError("INVALID_REQUEST", "目录读取参数无效。")

      case "personal.load":
        return personal.load(params.key as PersonalKey)
      case "personal.save":
        return personal.save(params.key as PersonalKey, params.revision as number, params.value as PersonalValue)
      case "personal.renameConversation":
        return personal.renameConversation(params.key as Extract<PersonalKey, { kind: "conversation" }>, params.title as string)

      case "fsBrowser.list": {
        const id = accountId()
        if (!id) return requireLogin()
        if (!fsBrowser) return localError("SERVICE_UNAVAILABLE", "当前环境不支持远程目录浏览器。")
        const targetPath = params.path === undefined ? undefined : typeof params.path === "string" ? params.path : null
        const mode = params.mode === undefined ? "directories" : params.mode
        if (targetPath === null || (mode !== "directories" && mode !== "all")) {
          return localError("INVALID_REQUEST", "目录浏览参数无效。")
        }
        return fsBrowser.list(targetPath, mode)
      }
      case "trace.load": {
        const id = accountId()
        if (!id) return requireLogin()
        if (!trace) return localError("SERVICE_UNAVAILABLE", "当前环境未启用执行轨迹服务。")
        if (!isUuid(params.conversationId)) {
          return localError("INVALID_REQUEST", "轨迹查询会话标识无效。")
        }
        return trace.loadConversationTrace(params.conversationId)
      }
      default: {
        const _exhaustive: never = method
        void _exhaustive
        return localError("INVALID_REQUEST", `未知的 RPC 方法：${String(method)}`)
      }
    }
  }) as PersonalRpcDispatcher
}
