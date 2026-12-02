/**
 * 本次交付选材准备：无正文/固定快照直接核对；明确范围或本人成功轮才生成对应不可变快照。
 * 账号/Project/Task版本 → 用户固定选择 → 必要的逐轮确认 → 固定snapshotIds/receipt → 提交前再核对。
 * 不从Task.conversationId推导选材，不等待整会话或未选历史，之后的新轮不改写已准备范围。
 */
import { identityError, type CollaborationClient, type CollaborationState, type ConversationUploads } from "@workbench/collaboration-client"
import type { CollaborationResult, TaskConversationReceipt, TaskTransitionRequest } from "@workbench/collaboration-client/types"
import type { TaskDeliveryPreparation, TaskDeliverySelection } from "../../shared/desktop-hosts.js"
import type { LocalExecutionCoordinator } from "../local-execution-coordinator.js"

type Prepared = { generation: number; accountId: string; selection: string; value: TaskDeliveryPreparation }
const sameIds = (a: readonly string[], b: readonly string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())

/** 每个窗口持有一份准备结果；从原CollaborationAppsHost调用，不增加线上准备接口。 */
export class TaskDeliveryService {
  readonly #prepared = new Map<string, Prepared>()
  readonly #revisions = new Map<string, number>()
  readonly #controllers = new Set<AbortController>()
  readonly #unsubscribe: () => void

  constructor(private readonly identity: CollaborationState, private readonly uploads: ConversationUploads | null,
    private readonly execution: Pick<LocalExecutionCoordinator, "waitForFinalizedTurns">) {
    this.#unsubscribe = identity.onStateChanged(() => {
      const current = identity.personalIdentity()
      for (const [key, prepared] of this.#prepared) {
        if (current?.accountId !== prepared.accountId || current?.generation !== prepared.generation || current.offline) this.#prepared.delete(key)
      }
      if (!current || current.offline) for (const controller of this.#controllers) controller.abort()
    })
  }

  async prepare(workspace: string, project: string, taskId: string, selection: TaskDeliverySelection): Promise<CollaborationResult<TaskDeliveryPreparation>> {
    const token = this.identity.personalIdentity()
    if (!token || token.offline) return identityError("AUTHENTICATION_REQUIRED", "请先登录后准备交付。")
    const key = JSON.stringify([workspace, project, taskId])
    const revision = (this.#revisions.get(key) ?? 0) + 1
    this.#revisions.set(key, revision)
    const prior = this.#prepared.get(key)
    this.#prepared.delete(key)
    const controller = new AbortController()
    this.#controllers.add(controller)
    try {
      const result = await this.identity.withWorkspace(workspace, async client => {
        const detail = await client.readTask(workspace, project, taskId)
        if (!detail.ok) return detail
        if (detail.value.task.assigneeId !== token.accountId || detail.value.task.status !== "doing") return identityError("TASK_ROLE_REQUIRED", "仅当前受让人可为进行中的任务准备交付。")
        if (detail.value.task.projectId !== project || detail.value.task.taskId !== taskId) return identityError("INVALID_SERVER_RESPONSE", "返回任务与当前项目不符。")
        if (prior?.generation === token.generation && prior.accountId === token.accountId
          && prior.selection === JSON.stringify(selection) && prior.value.expectedVersion === detail.value.task.version) return { ok: true as const, value: prior.value }
        let snapshotIds: string[] = []
        let receipt: TaskConversationReceipt | null = null
        if (selection.kind === "snapshots") {
          if (selection.snapshotIds.length > 10 || new Set(selection.snapshotIds).size !== selection.snapshotIds.length) return identityError("INVALID_REQUEST", "固定快照最多10个且不能重复。")
          for (const id of selection.snapshotIds) {
            const snapshot = await client.readSnapshot(workspace, project, id)
            if (!snapshot.ok) return snapshot
            if (snapshot.value.projectId !== project) return identityError("INVALID_SERVER_RESPONSE", "快照不属于当前项目。")
          }
          snapshotIds = [...selection.snapshotIds]
        } else if (selection.kind === "cloud_range" || selection.kind === "completed_turns") {
          const conversation = await client.getProjectConversation(workspace, project, selection.conversationId, controller.signal)
          if (!conversation.ok) return conversation
          if (selection.kind === "completed_turns") {
            if (conversation.value.conversation.ownerUserId !== token.accountId || !this.uploads) return identityError("CONVERSATION_FORBIDDEN", "本机轮次只从本人会话选择；其他成员材料请使用云端固定快照。")
            const scope = { accountId: token.accountId, workspaceId: workspace, projectId: project, conversationId: selection.conversationId }
            const finalized = await this.execution.waitForFinalizedTurns(scope, selection.turnIds)
            if (!finalized.ok) return finalized
            const confirmation = await this.uploads.confirmThrough(scope, selection.turnIds, controller.signal)
            if (!confirmation.ok) return confirmation
            receipt = confirmation.value
          } else {
            receipt = { conversationId: selection.conversationId, fromSequence: selection.fromSequence, throughSequence: selection.throughSequence }
          }
          const fixed = await this.#snapshot(client, workspace, project, receipt, controller.signal)
          if (!fixed.ok) return fixed
          snapshotIds = [fixed.value]
        }
        // kind=none刻意不访问执行器、上传队列或来源会话。
        return { ok: true as const, value: { expectedVersion: detail.value.task.version, snapshotIds, conversationReceipt: receipt } }
      }, { publishConnectionError: false })
      const current = this.identity.personalIdentity()
      if (controller.signal.aborted || this.#revisions.get(key) !== revision || current?.accountId !== token.accountId
        || current.generation !== token.generation || current.offline) return identityError("TASK_SYNC_PENDING", "交付选择或账号已变化，请重新准备。")
      if (result.ok) this.#prepared.set(key, { generation: token.generation, accountId: token.accountId, selection: JSON.stringify(selection), value: structuredClone(result.value) })
      return result
    } finally { this.#controllers.delete(controller) }
  }

  /** 最后复核准备结果与实际提交范围，原Task来源和会话当前最新水位不参与比较。 */
  async verify(workspace: string, project: string, taskId: string, request: TaskTransitionRequest): Promise<CollaborationResult<null>> {
    if (request.targetStatus !== "review") return { ok: true, value: null }
    const current = this.identity.personalIdentity()
    const prepared = this.#prepared.get(JSON.stringify([workspace, project, taskId]))
    if (!current || current.offline || !prepared || prepared.generation !== current.generation || prepared.accountId !== current.accountId
      || !request.delivery || request.expectedVersion !== prepared.value.expectedVersion
      || !sameIds(request.delivery.snapshotIds, prepared.value.snapshotIds)
      || JSON.stringify(request.delivery.conversationReceipt) !== JSON.stringify(prepared.value.conversationReceipt)) return identityError("TASK_SYNC_PENDING", "实际交付材料与准备结果不一致，请重新准备。")
    // 同一请求第一次可能已提交成功但响应丢失。这里不能用第二次readTask的review状态挡住重放；
    // 紧接着的唯一transitions请求在当前登录身份下原子核对权限、请求回执、版本与状态。
    return { ok: true, value: null }
  }

  async #snapshot(client: CollaborationClient, workspace: string, project: string, receipt: TaskConversationReceipt, signal: AbortSignal): Promise<CollaborationResult<string>> {
    if (!Number.isSafeInteger(receipt.fromSequence) || !Number.isSafeInteger(receipt.throughSequence)
      || receipt.fromSequence < 1 || receipt.throughSequence < receipt.fromSequence) return identityError("INVALID_REQUEST", "请选择有效的固定起止序号。")
    signal.throwIfAborted()
    const snapshot = await client.createSnapshot(workspace, project, { sourceConversationId: receipt.conversationId,
      range: { type: "range", fromSequence: receipt.fromSequence, toSequence: receipt.throughSequence } })
    if (!snapshot.ok) return snapshot
    if (snapshot.value.projectId !== project || snapshot.value.sourceConversationId !== receipt.conversationId
      || snapshot.value.fromSequence !== receipt.fromSequence || snapshot.value.toSequence !== receipt.throughSequence) return identityError("INVALID_SERVER_RESPONSE", "服务未确认选中的准确范围。")
    return { ok: true, value: snapshot.value.snapshotId }
  }

  dispose(): void {
    this.#unsubscribe()
    for (const controller of this.#controllers) controller.abort()
    this.#prepared.clear(); this.#revisions.clear()
  }
}
