/** 通用新会话准备页，应用选择 Agent、保留原草稿并提交创建意图。 */
import type { ReactElement } from "react"
import type { AcpAgentInfo } from "@workbench/acp-runtime/types"
import { BrandMark } from "../common/index.js"
import { ConversationComposer } from "../conversation/index.js"
import type { RenderingActions } from "../rendering/index.js"
import type { ConversationComposerView } from "../conversation/index.js"
import { buildDirectoryContextView, handleDirectoryContextAction } from "./session-state.js"
import type { ConversationScope, ConversationFileTarget } from "../contracts/index.js"
import { AgentPreflightCard, type AgentPreflightCardProps } from "./agent-preflight-card.js"
import { NEW_SESSION_DRAFT_ID, type AgentSessionExtensions, type NewSessionDraft } from "./types.js"
import { newSessionConversationDraft } from "./session-state.js"

export type NewSessionPageProps = {
  readonly scope?: ConversationScope
  readonly fileTarget?: ConversationFileTarget | null
  readonly visible: boolean
  readonly extensions?: Pick<AgentSessionExtensions, "references" | "mentionGroups" | "mentionBadgeLabel"
    | "onRequestMentionCandidates" | "onSelectMentionCandidate" | "onReferenceAction" | "composerExtraSlot">
  readonly contextLabel?: string
  readonly preflight?: AgentPreflightCardProps
  readonly labels?: {
    readonly title?: string
    readonly region?: string
    readonly placeholder?: string
    readonly start?: string
    readonly emptyDraft?: string
    readonly mentionUnavailable?: string
  }
  readonly draft: NewSessionDraft
  readonly busy: boolean
  readonly canCreateConversation?: boolean
  readonly createBlockedReason?: string
  readonly agentLabel?: string
  readonly agentAvailable?: boolean
  readonly providers?: readonly AcpAgentInfo[]
  readonly selectedProviderId?: string
  readonly recentDirectories?: readonly string[]
  readonly rendering?: RenderingActions
  readonly errorMessage?: string | null
  readonly onChooseDirectory: () => void
  readonly onSelectDirectory?: (directoryPath: string) => void
  readonly onSelectProvider?: (providerId: string) => void
  readonly onDraftChange: (text: string, selectionStart: number, selectionEnd: number) => void
  readonly onStartSession: () => void
}

export function NewSessionPage({
  scope = { conversationId: NEW_SESSION_DRAFT_ID },
  fileTarget = null,
  visible,
  extensions,
  contextLabel,
  preflight,
  labels,
  draft,
  busy,
  canCreateConversation = true,
  createBlockedReason,
  agentLabel: providedAgentLabel,
  agentAvailable: providedAgentAvailable,
  providers,
  selectedProviderId,
  recentDirectories,
  rendering,
  errorMessage,
  onChooseDirectory,
  onSelectDirectory,
  onSelectProvider,
  onDraftChange,
  onStartSession,
}: NewSessionPageProps): ReactElement {
  const providerId = selectedProviderId ?? draft.providerId ?? providers?.find(item => item.available)?.id ?? providers?.[0]?.id
  const provider = providers?.find(item => item.id === providerId)
  const agentAvailable = providedAgentAvailable ?? provider?.available ?? false
  const agentLabel = providedAgentLabel ?? (provider
    ? provider.label + (provider.available ? " · 本机可用" : " · " + (provider.reason ?? "暂不可用"))
    : "未检测到本机 Agent")
  const hasPrompt = draft.draftText.trim().length > 0 || draft.referenceIds.length > 0
  const canSubmit = Boolean(draft.directoryPath && hasPrompt && canCreateConversation && !busy)
  const disabledReason = !draft.directoryPath
    ? "请先选择一个本机工作目录"
    : !hasPrompt
      ? labels?.emptyDraft ?? "请输入事项开始本机对话"
      : !canCreateConversation
        ? createBlockedReason ?? "当前尚不能发起新会话"
        : busy
          ? "创建中…"
          : undefined

  const switchingAvailability = busy
    ? { enabled: false, reason: "正在创建会话…" }
    : { enabled: true }
  const { directory: directoryContext, recentById } = buildDirectoryContextView({
    directoryPath: draft.directoryPath,
    recentDirectories,
    switchingAvailability,
    canCopyPath: Boolean(rendering?.copyText),
  })

  const controls: ConversationComposerView["controls"] = providers && providers.length > 0 && onSelectProvider
    ? [{
        id: "provider",
        label: "Agent",
        selectedId: providerId,
        availability: switchingAvailability,
        items: providers.map(provider => ({
          id: provider.id,
          label: provider.label,
          ...(provider.available ? {} : { description: provider.reason ?? "暂不可用" }),
          availability: provider.available
            ? { enabled: true }
            : { enabled: false, reason: provider.reason ?? "暂不可用" },
        })),
      }]
    : []

  const composer: ConversationComposerView = {
    primaryActions: "send",
    send: { enabled: canSubmit, reason: disabledReason ?? labels?.start ?? "开始会话" },
    cancel: { enabled: false },
    commands: [],
    controls,
    references: extensions?.references ?? [],
    attachments: [],
    fileTarget,
    mentionGroups: extensions?.mentionGroups,
    contextBar: {
      directory: directoryContext,
    },
    contextMenu: {
      title: "添加上下文",
      tooltip: "添加上下文",
      items: [
        {
          id: "files",
          label: "本机文件",
          icon: "file",
          behavior: "custom",
          availability: { enabled: false, reason: "开始会话后可添加本机文件" },
        },
        {
          id: "folder",
          label: "本机目录",
          icon: "folder",
          behavior: "custom",
          availability: { enabled: false, reason: "开始会话后可添加本机目录" },
        },
        {
          id: "mention",
          label: "提及",
          icon: "mention",
          behavior: "mention",
          badge: extensions?.mentionBadgeLabel,
          availability: extensions?.onRequestMentionCandidates
            ? switchingAvailability
            : { enabled: false, reason: labels?.mentionUnavailable ?? "开始会话后可使用提及" },
        },
        {
          id: "actions",
          label: "命令",
          icon: "action",
          behavior: "command",
          availability: { enabled: false, reason: "开始会话后可使用斜杠命令" },
        },
      ],
    },
  }

  return (
    <section className="session-new-page" aria-label={labels?.region ?? "新会话准备"}>
      <div className="home-welcome">
        <div className="home-brand-row">
          <span className="home-logo" aria-hidden="true">
            <BrandMark />
          </span>
          <div className="home-heading">
            <h1>{labels?.title ?? "今天想推进什么？"}</h1>
            {contextLabel && <span className="hui-badge" data-tone="muted">{contextLabel}</span>}
          </div>
        </div>
        {preflight && <AgentPreflightCard {...preflight} />}
        <div className="session-new-composer">
          <ConversationComposer
            scope={scope}
            visible={visible}
            model={composer}
            draft={newSessionConversationDraft(draft)}
            actions={{
              onViewChange: (_source, change) => {
                if (change.kind === "draft-text") onDraftChange(change.text, change.selectionStart, change.selectionEnd)
              },
              onSend: async () => ({ status: "accepted" }),
              onCapabilitySelect: (_source, controlId, itemId) => {
                if (controlId === "provider") onSelectProvider?.(itemId)
              },
              onDirectoryContextAction: (_source, itemId) => {
                handleDirectoryContextAction({
                  itemId,
                  directoryPath: draft.directoryPath,
                  recentById,
                  onChooseDirectory,
                  onSelectDirectory,
                  onCopyPath: path => { void rendering?.copyText?.(path).catch(() => {}) },
                })
              },
              onRequestMentionCandidates: extensions?.onRequestMentionCandidates,
              onSelectMentionCandidate: extensions?.onSelectMentionCandidate,
              onReferenceAction: extensions?.onReferenceAction,
            }}
            sendBlocked={busy}
            cancelBlocked
            submitOnEnter={false}
            placeholder={labels?.placeholder ?? "输入你想推进的事项…"}
            onSend={() => { if (canSubmit) onStartSession() }}
            onCancel={() => {}}
          >
            {!agentAvailable && (providers !== undefined || providedAgentAvailable !== undefined) && (
              <span
                className="hui-badge"
                data-tone="warn"
                data-size="xs"
                title={agentLabel}
              >
                <span className="hui-lamp" aria-hidden="true" />
                <span>{agentLabel}</span>
              </span>
            )}
            {extensions?.composerExtraSlot}
          </ConversationComposer>
        </div>
        {(errorMessage || (!canCreateConversation && createBlockedReason)) ? (
          <div className="session-new-send">
            <span
              className="session-new-status"
              data-tone={errorMessage ? "danger" : undefined}
              role={errorMessage ? "alert" : "status"}
            >
              {errorMessage || createBlockedReason}
            </span>
          </div>
        ) : null}
      </div>
    </section>
  )
}
