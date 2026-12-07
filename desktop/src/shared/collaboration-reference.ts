/**
 * 【功能定义】固定引用（快照 / 团队知识版本 / 本机固定材料）标识符编解码工具。
 */
import type { KnowledgeRef } from "@workbench/collaboration-client/types"
export { parseFixedReference, type FixedReference } from "@workbench/local-core/contracts"

export const knowledgeReferenceId = ({ knowledgeId, versionId }: KnowledgeRef): string => `knowledge:${knowledgeId}:${versionId}`
