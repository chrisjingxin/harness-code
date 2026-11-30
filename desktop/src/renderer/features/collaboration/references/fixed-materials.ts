/** 投影 HC-212 的实际固定材料。正文保留接口原值，日期、范围和来源只用于展示。 */
import type { CollaborationResult, KnowledgeVersion, SnapshotResponse } from "@workbench/collaboration-client/types"
import { knowledgeReferenceId, parseFixedReference, type CollaborationAppsHost, type LocalConversationsHost, type LocalFixedMaterial } from "../../../../shared/index.js"
import type { ProjectNavigationScope } from "../../project-navigation/index.js"
import type { ConversationSnapshot } from "./conversation-references.js"

export function snapshotMaterial(value: SnapshotResponse, ownerName: (id: string) => string): ConversationSnapshot {
  return {
    id: value.snapshotId,
    title: value.sourceTitle || "未命名会话",
    owner: ownerName(value.sourceOwnerUserId),
    version: value.snapshotId,
    uploadedAt: new Date(value.sourceSyncedAtMs).toLocaleString(),
    rangeLabel: value.fromSequence === null ? "已同步简报" : `已上传消息 ${value.fromSequence}–${value.toSequence}（${value.messageCount} 条）`,
    text: value.text,
    sourceConversationId: value.sourceConversationId,
  }
}

export function knowledgeMaterial(value: KnowledgeVersion, ownerName: (id: string) => string): ConversationSnapshot {
  return {
    id: knowledgeReferenceId({ knowledgeId: value.knowledgeId, versionId: value.version.versionId }),
    title: value.version.title,
    owner: ownerName(value.version.authorId),
    version: `v${value.version.version}`,
    uploadedAt: new Date(value.version.createdAtMs).toLocaleString(),
    rangeLabel: `${value.version.category} · 团队知识`,
    text: value.text,
    archived: value.archived,
  }
}

export async function readFixedMaterial(host: CollaborationAppsHost, scope: ProjectNavigationScope, id: string,
  ownerName: (id: string) => string, local?: Pick<LocalConversationsHost, "readLocalReference">): Promise<CollaborationResult<ConversationSnapshot>> {
  const reference = parseFixedReference(id)
  if (!reference) return { ok: false, error: { code: "INVALID_REQUEST", message: "引用标识不可用。", requestId: "", retryable: false } }
  if (reference.kind === "local") {
    if (!local) return { ok: false, error: { code: "SERVICE_UNAVAILABLE", message: "本机固定材料暂不可用。", requestId: "", retryable: true } }
    const result = await local.readLocalReference(reference.referenceId)
    if (!result.ok) return result
    if (result.value.locator.kind === "local_memory" && result.value.locator.workspaceId !== scope.workspaceId)
      return { ok: false, error: { code: "INVALID_REQUEST", message: "请选择同一团队的本人目标会话。", requestId: "", retryable: false } }
    return { ok: true, value: localMaterial(result.value) }
  }
  if (reference.kind === "snapshot") {
    const result = await host.readSnapshot(scope.workspaceId, scope.projectId, reference.snapshotId)
    return result.ok ? { ok: true, value: snapshotMaterial(result.value, ownerName) } : result
  }
  const result = await host.readKnowledgeVersion(scope.workspaceId, reference.knowledgeId, reference.versionId)
  return result.ok ? { ok: true, value: knowledgeMaterial(result.value, ownerName) } : result
}

/** 本机固定字节复用已有引用卡/预览结构，不投影为云端快照或知识。 */
export function localMaterial(value: LocalFixedMaterial): ConversationSnapshot {
  return { id: value.referenceId, title: value.title, owner: "本人", version: value.sha256.slice(0, 12),
    uploadedAt: new Date(value.createdAtMs).toLocaleString(), rangeLabel: "本机固定材料", text: value.text,
    ...(value.locator.kind === "local_message" ? { sourceConversationId: value.locator.conversationId } : {}) }
}
