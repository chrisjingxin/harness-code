/**
 * 【功能定义】本机个人会话独立存储与本机固定引用材料契约。
 * 【协作边界】纯 TypeScript DTO，零 Node/Electron/团队协作包依赖。
 */
import type { LocalExecutionRunSummary } from "./local-execution.js"
import type { DraftImage } from "./personal.js"
import type { LocalResult } from "./result.js"

export type LocalConversationStatus = "idle" | "running" | "waiting_approval" | "error"
export type LocalConversationShareMode = "full" | "summary_only"
export type LocalConversationShareStatus = "local_only" | "active" | "stopped"

export interface LocalMessageLocator {
  readonly kind: "local_message"
  readonly conversationId: string
  readonly turnId: string | null
  readonly field: "title" | "user" | "assistant" | "followup" | "tool"
  readonly itemIndex: number | null
  readonly sourceRevision: string
}

export interface LocalMemoryLocator {
  readonly kind: "local_memory"
  readonly workspaceId: string
  readonly document: "team" | "personal"
  readonly paragraph: number
  readonly sourceRevision: string
}

export type LocalSearchLocator = LocalMessageLocator | LocalMemoryLocator

export interface LocalReferenceRange {
  readonly start: number
  readonly end: number
}

export interface LocalReferenceInput {
  readonly locator: LocalSearchLocator
  readonly range: LocalReferenceRange | null
}

export interface LocalFixedMaterial {
  readonly referenceId: string
  readonly title: string
  readonly locator: LocalSearchLocator
  readonly text: string
  readonly sha256: string
  readonly createdAtMs: number
}

export type FixedReference =
  | { readonly kind: "snapshot"; readonly snapshotId: string }
  | { readonly kind: "knowledge"; readonly knowledgeId: string; readonly versionId: string }
  | { readonly kind: "local"; readonly referenceId: string }

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function parseFixedReference(id: unknown): FixedReference | null {
  if (typeof id !== "string") return null
  if (UUID_PATTERN.test(id)) return { kind: "snapshot", snapshotId: id }
  if (id.startsWith("local:") && UUID_PATTERN.test(id.slice(6))) return { kind: "local", referenceId: id }
  const [kind, knowledgeId, versionId, extra] = id.split(":")
  return kind === "knowledge" && extra === undefined && UUID_PATTERN.test(knowledgeId) && UUID_PATTERN.test(versionId)
    ? { kind, knowledgeId, versionId }
    : null
}

export function isLocalSearchLocator(value: unknown): value is LocalSearchLocator {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const data = value as Record<string, unknown>
  if (typeof data.sourceRevision !== "string" || !/^[0-9a-f]{64}$/.test(data.sourceRevision)) return false
  if (data.kind === "local_memory") {
    return Object.keys(data).every(key => ["kind", "workspaceId", "document", "paragraph", "sourceRevision"].includes(key))
      && typeof data.workspaceId === "string"
      && UUID_PATTERN.test(data.workspaceId)
      && ["team", "personal"].includes(String(data.document))
      && Number.isSafeInteger(data.paragraph)
      && Number(data.paragraph) >= 0
  }
  if (data.kind !== "local_message"
    || !Object.keys(data).every(key => ["kind", "conversationId", "turnId", "field", "itemIndex", "sourceRevision"].includes(key))
    || typeof data.conversationId !== "string"
    || !UUID_PATTERN.test(data.conversationId)) {
    return false
  }
  if (data.field === "title") return data.turnId === null && data.itemIndex === null
  if (typeof data.turnId !== "string" || !UUID_PATTERN.test(data.turnId)) return false
  if (data.field === "user" || data.field === "assistant") return data.itemIndex === null
  return (data.field === "followup" || data.field === "tool") && Number.isSafeInteger(data.itemIndex) && Number(data.itemIndex) >= 0
}

export function isLocalReferenceInput(value: unknown): value is LocalReferenceInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const data = value as Record<string, unknown>
  if (Object.keys(data).length !== 2 || !isLocalSearchLocator(data.locator)) return false
  if (data.range === null) return true
  if (!data.range || typeof data.range !== "object" || Array.isArray(data.range)) return false
  const range = data.range as Record<string, unknown>
  return Object.keys(range).length === 2
    && Number.isSafeInteger(range.start)
    && Number(range.start) >= 0
    && Number.isSafeInteger(range.end)
    && Number(range.end) > Number(range.start)
}

export type LocalConversationToolSummary = {
  readonly label: string
  readonly name?: string
  readonly summary?: string
  readonly status: "completed" | "failed"
  readonly tone: "read" | "write" | "neutral"
  readonly occurredAtMs: number
}

export type LocalConversationAttachment = {
  readonly label: string
  readonly kind: "file" | "directory"
  readonly path?: string
}

export type LocalConversationForkOrigin = {
  readonly conversationId: string
  readonly turnId: string
  readonly nativeSessionId?: string | null
  readonly sourceRunId?: string | null
  readonly forkedAtMs: number
}

export type LocalConversationRecord = {
  readonly conversationId: string
  readonly workspaceId: string | null
  readonly projectId: string | null
  readonly shareMode: LocalConversationShareMode | null
  readonly shareStatus: LocalConversationShareStatus
  readonly title: string
  readonly directoryPath: string | null
  readonly providerId: string | null
  readonly nativeSessionId?: string | null
  readonly forkedFrom?: LocalConversationForkOrigin | null
  readonly status: LocalConversationStatus
  readonly createdAtMs: number
  readonly updatedAtMs: number
  readonly publishedAtMs: number | null
  readonly stoppedAtMs: number | null
  readonly archivedAtMs?: number
  readonly pinnedAtMs?: number
  readonly syncedSequence: number
}

export type LocalConversationTurn = {
  readonly turnId: string
  readonly sequenceStart: number
  readonly sequenceEnd: number
  readonly userText: string
  readonly referenceIds?: readonly string[]
  readonly attachments?: readonly LocalConversationAttachment[]
  readonly images?: readonly DraftImage[]
  readonly followUps?: readonly { readonly text: string; readonly occurredAtMs: number }[]
  readonly tools?: readonly LocalConversationToolSummary[]
  readonly reply: string
  readonly status: "completed" | "cancelled" | "failed"
  readonly failure?: string
  readonly runSummary?: LocalExecutionRunSummary
  readonly acceptedAtMs: number
  readonly completedAtMs: number
}

export type LocalConversationDetail = {
  readonly record: LocalConversationRecord
  readonly nextSequence: number
  readonly historyTrimmed?: boolean
  readonly turns: readonly LocalConversationTurn[]
}

export type LocalConversationsListFilter = {
  readonly workspaceId?: string | null
  readonly includePublished?: boolean
}

export type CreateLocalConversationInput = {
  readonly conversationId?: string
  readonly workspaceId: string | null
  readonly title?: string
  readonly directoryPath?: string | null
  readonly providerId?: string | null
}

export type UpdateLocalConversationBindingPatch = {
  readonly directoryPath?: string | null
  readonly providerId?: string | null
  readonly nativeSessionId?: string | null
  readonly status?: LocalConversationStatus
}

export type ForkLocalConversationInput = {
  readonly sourceConversationId: string
  readonly turnId: string
  readonly targetConversationId: string
}

export type MarkLocalConversationPublishedInput = {
  readonly workspaceId: string
  readonly projectId: string
  readonly shareMode: LocalConversationShareMode
  readonly syncedSequence?: number
  readonly historyFromTurnIndex?: number
}

export interface LocalConversationsHost {
  createLocalReference(input: LocalReferenceInput): Promise<LocalResult<LocalFixedMaterial>>
  readLocalReference(referenceId: string): Promise<LocalResult<LocalFixedMaterial>>
  list(filter?: LocalConversationsListFilter): Promise<LocalResult<readonly LocalConversationRecord[]>>
  get(conversationId: string): Promise<LocalResult<LocalConversationDetail>>
  create(input: CreateLocalConversationInput): Promise<LocalResult<LocalConversationRecord>>
  forkFromTurn?(input: ForkLocalConversationInput): Promise<LocalResult<LocalConversationRecord>>
  rename(conversationId: string, title: string): Promise<LocalResult<LocalConversationRecord>>
  updateWorkspace(conversationId: string, workspaceId: string | null): Promise<LocalResult<LocalConversationRecord>>
  updateBinding(
    conversationId: string,
    patch: UpdateLocalConversationBindingPatch,
  ): Promise<LocalResult<LocalConversationRecord>>
  markPublished(
    conversationId: string,
    binding: MarkLocalConversationPublishedInput,
  ): Promise<LocalResult<LocalConversationRecord>>
  markSharingStopped(conversationId: string, stoppedAtMs?: number): Promise<LocalResult<LocalConversationRecord>>
  setArchived(conversationId: string, archived: boolean): Promise<LocalResult<LocalConversationRecord>>
  setPinned(conversationId: string, pinned: boolean): Promise<LocalResult<LocalConversationRecord>>
  revealDirectory(conversationId: string): Promise<LocalResult<null>>
  remove(conversationId: string): Promise<LocalResult<null>>
  onChanged?(listener: (event: { readonly conversationId: string }) => void): () => void
}
