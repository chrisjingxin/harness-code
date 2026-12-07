/**
 * 【功能定义】桌面主进程对 `@workbench/local-core` 的协作/窗口能力适配器。
 * 【协作边界】仅在 `desktop/src/main` 使用，把 `BrowserWindow` 与 `CollaborationState` 桥接为纯个人内核所需钩子。
 */
import type { BrowserWindow } from "electron"
import type { CollaborationState } from "@workbench/collaboration-client"
import type { CollaborationResult } from "@workbench/collaboration-client/types"
import type {
  LocalErrorCode,
  LocalExecutionCollaborationHooks,
  LocalExecutionEventSink,
  LocalResult,
  PersonalWorkspaceVerifier,
} from "@workbench/local-core"
import { safeSendToWindow } from "./main-safety.js"

function toLocalResult<T>(result: CollaborationResult<T>): LocalResult<T> {
  if (result.ok) return result
  return {
    ok: false,
    error: {
      code: result.error.code as LocalErrorCode,
      message: result.error.message,
      requestId: result.error.requestId,
      retryable: result.error.retryable,
      ...(result.error.expectedSequence !== undefined ? { expectedSequence: result.error.expectedSequence } : {}),
    },
  }
}

export function createWindowExecutionSink(window: BrowserWindow): LocalExecutionEventSink {
  return {
    isAlive: () => !window.isDestroyed(),
    publish: notice => safeSendToWindow(window, "workbench:local-execution:notice", notice),
  }
}

export function createDesktopWorkspaceVerifier(identity: CollaborationState): PersonalWorkspaceVerifier {
  return {
    async verifyProjectAccess(workspaceId, projectId) {
      const detail = await identity.withWorkspace(
        workspaceId,
        c => c.getProject(workspaceId, projectId),
        { publishConnectionError: false },
      )
      return detail.ok && detail.value.project.projectId === projectId
    },
    async verifyProjectConversation(workspaceId, projectId, conversationId) {
      const detail = await identity.withWorkspace(
        workspaceId,
        c => c.getProjectConversation(workspaceId, projectId, conversationId),
        { publishConnectionError: false },
      )
      if (!detail.ok || detail.value.conversation.projectId !== projectId || detail.value.conversation.conversationId !== conversationId) {
        return null
      }
      return { ownerUserId: detail.value.conversation.ownerUserId }
    },
  }
}

export function createDesktopCollaborationHooks(identity: CollaborationState): LocalExecutionCollaborationHooks {
  return {
    getProjectConversation: async (workspaceId, projectId, conversationId) =>
      toLocalResult(await identity.getProjectConversation(workspaceId, projectId, conversationId)),
    readSnapshot: async (workspaceId, projectId, snapshotId) =>
      toLocalResult(await identity.applicationWorkspace(workspaceId, c => c.readSnapshot(workspaceId, projectId, snapshotId))),
    readKnowledgeVersion: async (workspaceId, knowledgeId, versionId) =>
      toLocalResult(await identity.applicationWorkspace(workspaceId, async c => {
        const result = await c.readKnowledgeVersion(workspaceId, knowledgeId, versionId)
        return result.ok
          ? { ok: true, value: { title: result.value.version.title, version: result.value.version.version, text: result.value.text } }
          : result
      })),
  }
}
