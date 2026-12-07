/**
 * 桌面端本机会话执行适配包装：复用 `@workbench/workbench-ui/personal` 的 `useLocalExecution`，
 * 并注入桌面协作专用的云端上传失败提示（`applyCloudUploadNotice`）与团队资产诊断（`teamAssetDiagnostics`）。
 */
import type { DraftImage, DesktopLocalExecutionHost, LocalExecutionScope } from "../../../shared/index.js"
import { useLocalExecution as useSharedLocalExecution } from "@workbench/workbench-ui/personal"
import type { LocalSessionExecutionPort, SessionExecutionScope } from "./contracts.js"
import { applyCloudUploadNotice, teamAssetDiagnostics } from "./cloud-sync-merge.js"

export function useLocalExecution(
  host: DesktopLocalExecutionHost | undefined,
  project: SessionExecutionScope | null,
  conversationId: string | null,
  directory: string | null,
  selectionRevision: number,
  ownerName: string,
  onAccepted: (scope: SessionExecutionScope, conversationId: string, revision: number) => void,
  onWorkspaceRefresh?: (scope: SessionExecutionScope, conversationId: string) => void,
  preferredProviders?: Readonly<Record<string, string>>,
  onSessionTitleChange?: (scope: LocalExecutionScope, title: string | undefined) => void,
  onProviderChange?: (scope: LocalExecutionScope, providerId: string) => void,
  onTurnUploaded?: (scope: LocalExecutionScope, userSequence: number, images: readonly DraftImage[]) => void,
  onTurnFinished?: (scope: LocalExecutionScope) => void,
  onSharingStopped?: (scope: LocalExecutionScope) => void,
): LocalSessionExecutionPort | undefined {
  return useSharedLocalExecution(
    host,
    project,
    conversationId,
    directory,
    selectionRevision,
    ownerName,
    onAccepted,
    onWorkspaceRefresh,
    preferredProviders,
    onSessionTitleChange,
    onProviderChange,
    onTurnUploaded,
    onTurnFinished,
    onSharingStopped,
    {
      applyUploadNotice: applyCloudUploadNotice,
      formatExtraDiagnostics: teamAssetDiagnostics,
    },
  )
}
