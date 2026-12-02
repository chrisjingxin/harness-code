/** Task交付IPC的参数守卫；只接固定标识/范围/内容，不接受路径、命令或额外字段。线上最终校验仍复用唯一契约。 */
import type { TaskDeliveryInput } from "@workbench/collaboration-client/types"
import type { TaskDeliverySelection } from "../../shared/desktop-hosts.js"
import { isPlainObject, isPositiveSafeInteger, isUuid } from "../ipc-guard.js"
const exact = (value: Record<string, unknown>, keys: string[]) => keys.length === Object.keys(value).length && keys.every(k => Object.hasOwn(value, k))
const ids = (value: unknown, max: number): value is string[] => Array.isArray(value) && value.length <= max && value.every(isUuid) && new Set(value).size === value.length
function url(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false
  try { const u = new URL(value); return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password }
  catch { return false }
}
export function isTaskDeliverySelection(value: unknown): value is TaskDeliverySelection {
  if (!isPlainObject(value)) return false
  if (value.kind === "none") return exact(value, ["kind"])
  if (value.kind === "snapshots") return exact(value, ["kind", "snapshotIds"]) && ids(value.snapshotIds, 10)
  if (value.kind === "completed_turns") return exact(value, ["kind", "conversationId", "turnIds"])
    && isUuid(value.conversationId) && ids(value.turnIds, 20) && value.turnIds.length > 0
  return value.kind === "cloud_range" && exact(value, ["kind", "conversationId", "fromSequence", "throughSequence"])
    && isUuid(value.conversationId) && isPositiveSafeInteger(value.fromSequence) && isPositiveSafeInteger(value.throughSequence)
    && value.fromSequence <= value.throughSequence
}
export function isTaskDeliveryInput(value: unknown): value is TaskDeliveryInput {
  if (!isPlainObject(value) || !exact(value, ["summary", "repositories", "snapshotIds", "attachmentIds", "conversationReceipt"])
    || typeof value.summary !== "string" || !value.summary.trim() || [...value.summary].length > 4000
    || Buffer.byteLength(value.summary) > 8192 || !ids(value.snapshotIds, 10) || !ids(value.attachmentIds, 10)
    || !Array.isArray(value.repositories) || value.repositories.length > 10) return false
  for (const repo of value.repositories) {
    if (!isPlainObject(repo) || !exact(repo, ["repositoryId", "repositoryUrl", "branch", "commitSha", "pullRequestUrl"])
      || !(repo.repositoryId === null || isUuid(repo.repositoryId)) || !url(repo.repositoryUrl)
      || !(repo.branch === null || (typeof repo.branch === "string" && repo.branch.trim() && [...repo.branch].length <= 255))
      || !(repo.commitSha === null || (typeof repo.commitSha === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(repo.commitSha)))
      || !(repo.pullRequestUrl === null || url(repo.pullRequestUrl))) return false
  }
  const receipt = value.conversationReceipt
  if (receipt !== null && (!isPlainObject(receipt) || !exact(receipt, ["conversationId", "fromSequence", "throughSequence"])
    || !isUuid(receipt.conversationId) || !isPositiveSafeInteger(receipt.fromSequence) || !isPositiveSafeInteger(receipt.throughSequence)
    || receipt.fromSequence > receipt.throughSequence)) return false
  return Buffer.byteLength(JSON.stringify(value)) <= 32 * 1024
}
