/** 视图状态、草稿修订与目录菜单。浏览器或桌面应用均可使用这些纯转换。 */
import { directoryBasename } from "../common/index.js"
import { MAX_DRAFT_ANNOTATIONS, MAX_DRAFT_IMAGES, type DraftImage } from "../contracts/index.js"
import type {
  ConversationDraft, ConversationAvailability, ConversationContextActionItem, ConversationDirectoryContextView,
  ConversationViewChange, ConversationViewState,
} from "../conversation/index.js"

import type { NewSessionDraft } from "./types.js"

/** 构造输入框顶部的工作目录上下文视图及最近目录映射，供本机会话与新建会话页复用。 */
export function buildDirectoryContextView(input: {
  readonly directoryPath: string | null
  readonly recentDirectories?: readonly string[]
  readonly statusLabel?: string
  readonly statusTone?: "default" | "warning" | "danger"
  readonly quickAction?: ConversationDirectoryContextView["quickAction"]
  readonly switchingAvailability: ConversationAvailability
  readonly confirmItem?: { readonly label: string; readonly availability: ConversationAvailability }
  readonly canCopyPath?: boolean
}): {
  readonly directory: ConversationDirectoryContextView
  readonly recentById: Readonly<Record<string, string>>
} {
  const {
    directoryPath,
    recentDirectories = [],
    statusLabel,
    statusTone,
    quickAction,
    switchingAvailability,
    confirmItem,
    canCopyPath,
  } = input
  const items: ConversationContextActionItem[] = []
  const recentById: Record<string, string> = {}

  if (confirmItem) {
    items.push({
      id: "confirm",
      label: confirmItem.label,
      description: directoryPath ?? undefined,
      tone: "accent",
      availability: confirmItem.availability,
    })
  }

  const orderedDirs: string[] = []
  const pushUnique = (path: string | null | undefined) => {
    const trimmed = path?.trim()
    if (trimmed && !orderedDirs.includes(trimmed)) orderedDirs.push(trimmed)
  }
  pushUnique(directoryPath)
  for (const path of recentDirectories) pushUnique(path)

  orderedDirs.forEach((path, index) => {
    const id = `recent:${index}`
    recentById[id] = path
    items.push({
      id,
      label: directoryBasename(path) || path,
      description: path,
      active: path === directoryPath,
      availability: switchingAvailability,
    })
  })

  if (directoryPath && canCopyPath) {
    items.push({
      id: "copy-path",
      label: "复制完整路径",
      availability: { enabled: true },
    })
  }

  items.push({
    id: "choose",
    label: "选择本机文件夹…",
    tone: "accent",
    availability: switchingAvailability,
  })

  return {
    directory: {
      label: directoryBasename(directoryPath) || "选择工作目录",
      fullPath: directoryPath,
      ...(statusLabel ? { statusLabel } : {}),
      ...(statusTone ? { statusTone } : {}),
      ...(quickAction ? { quickAction } : {}),
      availability: { enabled: true },
      items,
    },
    recentById,
  }
}

/** 统一分发顶部工作目录浮层的条目点击动作。 */
export function handleDirectoryContextAction(input: {
  readonly itemId: string
  readonly directoryPath: string | null
  readonly recentById: Readonly<Record<string, string>>
  readonly onConfirmDirectory?: () => void
  readonly onChooseDirectory?: () => void
  readonly onSelectDirectory?: (directoryPath: string) => void
  readonly onCopyPath?: (directoryPath: string) => void
}): void {
  const { itemId, directoryPath, recentById, onConfirmDirectory, onChooseDirectory, onSelectDirectory, onCopyPath } = input
  if (itemId === "confirm") {
    onConfirmDirectory?.()
    return
  }
  if (itemId === "choose") {
    onChooseDirectory?.()
    return
  }
  if (itemId === "copy-path") {
    if (directoryPath) onCopyPath?.(directoryPath)
    return
  }
  const nextPath = recentById[itemId]
  if (nextPath && nextPath !== directoryPath) {
    onSelectDirectory?.(nextPath)
  }
}

export const EMPTY_CONVERSATION_VIEW_STATE: ConversationViewState = {
  scroll: { anchorEntryId: null, offsetPx: 0, following: true, seenContentRevision: null },
  expandedTools: [],
  expandedOutputs: [],
  draft: { text: "", selectionStart: 0, selectionEnd: 0, revision: 0, referenceIds: [], attachmentIds: [], annotations: [], images: [] },
  interactions: {},
}

export function applyConversationViewChange(
  previous: ConversationViewState,
  change: ConversationViewChange,
): ConversationViewState {
  switch (change.kind) {
    case "scroll":
      return { ...previous, scroll: change.value }
    case "tool":
      return {
        ...previous,
        expandedTools: change.expanded
          ? (previous.expandedTools.includes(change.entryId) ? previous.expandedTools : [...previous.expandedTools, change.entryId])
          : previous.expandedTools.filter(id => id !== change.entryId),
      }
    case "output":
      return {
        ...previous,
        expandedOutputs: change.expanded
          ? (previous.expandedOutputs.includes(change.entryId) ? previous.expandedOutputs : [...previous.expandedOutputs, change.entryId])
          : previous.expandedOutputs.filter(id => id !== change.entryId),
      }
    case "draft-text":
      return {
        ...previous,
        draft: {
          ...previous.draft,
          text: change.text,
          selectionStart: change.selectionStart,
          selectionEnd: change.selectionEnd,
          revision: previous.draft.revision + 1,
        },
      }
    case "draft-references":
      return {
        ...previous,
        draft: { ...previous.draft, referenceIds: [...change.referenceIds], revision: previous.draft.revision + 1 },
      }
    case "draft-attachments":
      return {
        ...previous,
        draft: { ...previous.draft, attachmentIds: [...change.attachmentIds], revision: previous.draft.revision + 1 },
      }
    case "draft-annotations":
      return {
        ...previous,
        draft: {
          ...previous.draft,
          annotations: change.annotations.slice(0, MAX_DRAFT_ANNOTATIONS),
          revision: previous.draft.revision + 1,
        },
      }
    case "draft-images":
      return {
        ...previous,
        draft: {
          ...previous.draft,
          images: change.images.slice(0, MAX_DRAFT_IMAGES),
          revision: previous.draft.revision + 1,
        },
      }
    case "clear-draft":
      if (previous.draft.revision !== change.expectedRevision) return previous
      return {
        ...previous,
        draft: { ...EMPTY_CONVERSATION_VIEW_STATE.draft, annotations: [], images: [], revision: previous.draft.revision + 1 },
      }
    case "interaction": {
      const nextInteractions = { ...previous.interactions }
      if (change.answer === null) delete nextInteractions[change.interactionId]
      else nextInteractions[change.interactionId] = change.answer
      return { ...previous, interactions: nextInteractions }
    }
  }
}

/** 部分 ACP Agent 会把伪工具调用标记误报为会话标题，命中即整条丢弃。 */
const TOOL_CALL_MARKUP_TITLE_RE = /<\s*\/?\s*(tool_call|tool_use|function_call|invoke)\b|^\s*[{[]\s*"(?:name|tool|function)"\s*:/i

export function isToolCallMarkupTitle(title: string): boolean {
  return TOOL_CALL_MARKUP_TITLE_RE.test(title)
}

/** 本机手动标题优先于当前 Agent 建议与服务端登记标题。 */
export function resolveConversationTitle(conversationTitle: string, sessionTitle?: string | null, customTitle?: string): string {
  return customTitle?.trim() || sessionTitle?.trim() || conversationTitle.trim() || "未命名会话"
}

/** Markdown 导出的轮次输入，忽略应用内部存储字段。 */
export type ConversationMarkdownTurn = {
  readonly sequenceStart: number
  readonly turnId: string
  readonly userText: string
  readonly reply: string
  readonly status: "completed" | "cancelled" | "failed"
  readonly failure?: string
  readonly attachments?: readonly { readonly label: string }[]
  readonly images?: readonly DraftImage[]
  readonly followUps?: readonly { readonly text: string }[]
}

/**
 * 将一段会话导出为 Markdown 文本（供「复制为 Markdown」菜单项使用）：
 * - 按 `sequenceStart` 升序逐轮输出 `## 用户` / `## 用户（追加）` / `## 助手` 小节，各节之间空一行；
 * - 附件只输出展示名（`label`），不输出任何绝对路径；图片折叠为 `[图片 ×N]` 一行；
 * - 终态为停止/失败时助手小节追加 `（本轮已停止）` / `（本轮失败：{failure}）`；
 * - 不输出引用标识与工具摘要；结尾保留单个换行符。
 */
export function conversationToMarkdown(
  title: string,
  turns: readonly ConversationMarkdownTurn[],
  options: { readonly historyTrimmed?: boolean } = {},
): string {
  const sorted = [...turns].sort(
    (a, b) => a.sequenceStart - b.sequenceStart || a.turnId.localeCompare(b.turnId),
  )
  const blocks: string[] = [`# ${title.trim() || "新会话"}`]
  if (options.historyTrimmed) {
    blocks.push("> 早期轮次已折叠或省略。")
  }
  for (const turn of sorted) {
    const userLines = [`## 用户`, turn.userText]
    if (turn.attachments?.length) {
      userLines.push(`附件：${turn.attachments.map(item => item.label).join("、")}`)
    }
    if (turn.images?.length) {
      userLines.push(`[图片 ×${turn.images.length}]`)
    }
    blocks.push(userLines.join("\n"))
    for (const followUp of turn.followUps ?? []) {
      blocks.push([`## 用户（追加）`, followUp.text].join("\n"))
    }
    const notice = turn.status === "cancelled"
      ? "（本轮已停止）"
      : turn.status === "failed"
        ? `（本轮失败：${turn.failure ?? "未知原因"}）`
        : null
    const assistantContent = [turn.reply, notice].filter(Boolean).join("\n\n")
    if (assistantContent) {
      blocks.push([`## 助手`, assistantContent].join("\n"))
    }
  }
  return `${blocks.join("\n\n")}\n`
}

/** 新建页将应用草稿投影为通用输入框草稿。 */
export function newSessionConversationDraft(value: NewSessionDraft): ConversationDraft {
  return {
    text: value.draftText, referenceIds: value.referenceIds, revision: value.revision,
    selectionStart: value.selectionStart, selectionEnd: value.selectionEnd, attachmentIds: [],
  }
}

export const ATTACHMENTS_UNAVAILABLE_MESSAGE = "本机 Agent 暂不支持附件。移除附件后可发送，当前草稿已保留。"
