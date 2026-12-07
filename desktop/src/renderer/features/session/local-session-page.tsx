/** 将桌面主进程作用域和团队扩展接入单机 ACP 会话视图。 */
import type { ReactNode } from "react"
import { AgentSessionPage, type AgentSessionPageProps, type AgentSessionPort } from "@workbench/workbench-ui/session"
import { withKnowledgeToolFeedback } from "../collaboration/knowledge/knowledge-tool-feedback.js"
import { KnowledgeDraftButton } from "../knowledge-drafts/knowledge-draft-button.js"
import { cloudUploadStatus, mergeCloudSyncedTurns } from "./cloud-sync-merge.js"
import type { LocalSessionExecutionPort, ProjectConversationSummary, SessionExecutionScope, SessionExternalHooks } from "./contracts.js"

export type LocalSessionPageProps = Omit<AgentSessionPageProps, "extensions" | "execution" | "title" | "fileTarget"> & {
  readonly execution: LocalSessionExecutionPort
  readonly executionScope: SessionExecutionScope
  readonly conversation: ProjectConversationSummary
  readonly headerBar?: ReactNode
  readonly attachmentsSlot?: ReactNode
  readonly hooks?: SessionExternalHooks
}

export function LocalSessionPage({
  conversation, executionScope, execution, headerBar, attachmentsSlot, hooks, ...view
}: LocalSessionPageProps) {
  const id = conversation.conversationId
  const { workspaceId, accountId, projectId } = executionScope
  const { send, cancel, getAvailability, getCloudSync, getExtraDiagnostics, ...actions } = execution
  const availability = getAvailability(id)
  const cloud = getCloudSync?.(id)
  const uploadStatus = cloudUploadStatus(cloud)
  const active = execution.getView?.(id)
  const agentPort: AgentSessionPort = {
    ...actions,
    getView: actions.getView ? conversationId => {
      const current = actions.getView?.(conversationId)
      if (!current || current.failure || conversationId !== id || !uploadStatus) return current
      return { ...current, failure: uploadStatus }
    } : undefined,
    getAvailability: conversationId => {
      const { available, reason, directoryStatus } = getAvailability(conversationId)
      return { available, reason, directoryStatus }
    },
    send: send ? input => send({ ...input, scope: executionScope }) : undefined,
    cancel: cancel ? conversationId => cancel(executionScope, conversationId) : undefined,
  }

  return <AgentSessionPage {...view} title={conversation.title} execution={agentPort}
    fileTarget={view.directoryPath || hooks?.onRequestMentionCandidates
      ? { rootId: conversation.ownerUserId, targetId: conversation.projectId }
      : null}
    extensions={{
      headerSlot: headerBar,
      topBannerSlot: attachmentsSlot,
      floatingActionSlot: workspaceId ? <div className="knowledge-draft-entry">
        <KnowledgeDraftButton key={JSON.stringify([accountId, workspaceId, id])}
          scope={{ accountId, workspaceId, projectId, conversationId: id }}
          workspaceId={workspaceId} accountId={accountId} disabled={!view.visible || !availability.available} />
      </div> : undefined,
      composerExtraSlot: hooks?.composerExtra,
      extraDiagnostics: getExtraDiagnostics?.(id),
      extraStatusText: availability.knowledgeStatus?.message,
      mentionBadgeLabel: "工作区与协作",
      mentionGroups: hooks?.mentionGroups,
      references: hooks?.references,
      onReferenceAction: hooks?.onReferenceAction,
      onRequestMentionCandidates: hooks?.onRequestMentionCandidates,
      onSelectMentionCandidate: hooks?.onSelectMentionCandidate,
      transformEntries: projected => {
        const merged = cloud?.syncedTurnRanges && active
          ? mergeCloudSyncedTurns(view.entries, active.entries, cloud.syncedTurnRanges)
          : projected
        const referenced = hooks?.renderHistoryReferences?.(merged) ?? merged
        return workspaceId
          ? withKnowledgeToolFeedback(referenced, window.collaborationApps, workspaceId, accountId)
          : referenced
      },
    }}
  />
}
