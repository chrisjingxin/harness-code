/** 待发消息的还原、编辑与运行中追发所用的纯数据。 */
import type { DraftImage } from "./draft.js"

/** 待发项保存用户原文及引用标识，实际发送时重新解析材料。 */
export type QueuedPrompt = {
  readonly requestId: string
  readonly text: string
  readonly referenceIds: readonly string[]
  readonly attachments: readonly string[]
  readonly images?: readonly DraftImage[]
}

/** starting 表示已经开始提交，进程中断后需由用户核对，禁止自动重发。 */
export type PromptQueueRecord = { readonly items: readonly QueuedPrompt[]; readonly starting?: string }
export type PromptQueueView = PromptQueueRecord & { readonly revision: number; readonly paused: boolean; readonly pausedReason?: string }
export type PromptQueueAction =
  | { readonly kind: "read" }
  | { readonly kind: "add"; readonly bindingId: string; readonly item: QueuedPrompt }
  | { readonly kind: "edit"; readonly requestId: string; readonly text: string }
  | { readonly kind: "remove"; readonly requestId: string }
  | { readonly kind: "resume"; readonly bindingId: string }

/** 在运行轮次中追发普通文本，斜杠命令仍走完整的新轮次流程。 */
export function isSteerText(text: string): boolean {
  return Boolean(text.trim()) && !/^\/[a-z][\w-]*(?:\s|$)/i.test(text.trimStart())
}

export const MAX_QUEUED_PROMPTS = 20
export const MAX_PROMPT_QUEUE_BYTES = 256 * 1024
export const MAX_QUEUED_PROMPT_CHARS = 16_384
