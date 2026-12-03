/** 团队资产窄端口：页面只持具名标识/相对包内容与配置状态，原生路径/个人秘密留在main。 */
import type * as A from "@workbench/collaboration-client/types"

export type SkillSelection = {
  selectionId: string
  key: string
  description: string
  files: A.SkillFile[]
  sizeBytes: number
  scanReport: A.AssetScanReport
}
/** Skill正文取已固定native选择，页面只能修改共同说明/适用范围，不能替换文件表。 */
export type AssetProposalInput = {
  requestId: string
  submit: boolean
  proposalId: string | null
  expectedRevision: number | null
  intent: "new" | "update"
  targetAssetId: string | null
  baseVersionId: string | null
  expectedAssetRevision: number | null
  title: string
  description: string
  scope: A.KnowledgeScope
  declaredHosts: string[]
} & (
  | { kind: "skill"; selectionId: string | null }
  | { kind: "mcp"; key: string; mcp: A.TeamMcpTemplate }
)
export type LocalAssetStatus = {
  assetId: string
  versionId: string
  enabled: boolean
  revision: number
  state: "prepared" | "configuration_required" | "disabled" | "withdrawn" | "unavailable"
  message: string
  configuredSlots: string[]
  missingSlots: string[]
  programConfirmed: boolean
  hasUpdate: boolean
}
export type AssetLocalAction =
  | "enable"
  | "disable"
  | "import_credentials"
  | "clear_credentials"
  | "choose_program"
export interface TeamAssetsHost {
  chooseSkill(
    workspaceId: string,
    declaredHosts: string[],
  ): Promise<A.CollaborationResult<SkillSelection | null>>
  saveProposal(
    workspaceId: string,
    input: AssetProposalInput,
  ): Promise<A.CollaborationResult<A.TeamAssetProposalDetail>>
  list(
    workspaceId: string,
    query: A.TeamAssetQuery,
  ): Promise<A.CollaborationResult<A.TeamAssetListResponse>>
  read(workspaceId: string, assetId: string): Promise<A.CollaborationResult<A.TeamAssetDetail>>
  versions(
    workspaceId: string,
    assetId: string,
    afterId: string | null,
  ): Promise<A.CollaborationResult<A.TeamAssetVersionListResponse>>
  readVersion(
    workspaceId: string,
    assetId: string,
    versionId: string,
  ): Promise<A.CollaborationResult<A.TeamAssetVersion>>
  proposals(
    workspaceId: string,
    view: "mine" | "review",
    status: A.TeamAssetProposal["status"] | null,
    afterId: string | null,
  ): Promise<A.CollaborationResult<A.TeamAssetProposalListResponse>>
  readProposal(
    workspaceId: string,
    proposalId: string,
    afterId: string | null,
  ): Promise<A.CollaborationResult<A.TeamAssetProposalDetail>>
  submit(
    workspaceId: string,
    proposalId: string,
    request: A.TeamAssetProposalActionRequest,
  ): Promise<A.CollaborationResult<A.TeamAssetProposalDetail>>
  withdrawProposal(
    workspaceId: string,
    proposalId: string,
    request: A.TeamAssetProposalActionRequest,
  ): Promise<A.CollaborationResult<A.TeamAssetProposalDetail>>
  review(
    workspaceId: string,
    proposalId: string,
    request: A.TeamAssetProposalReviewRequest,
  ): Promise<A.CollaborationResult<A.TeamAssetProposalDetail>>
  withdraw(
    workspaceId: string,
    assetId: string,
    request: A.TeamAssetWithdrawRequest,
  ): Promise<A.CollaborationResult<A.TeamAssetDetail>>
  localStatus(workspaceId: string): Promise<A.CollaborationResult<LocalAssetStatus[]>>
  localAction(
    workspaceId: string,
    assetId: string,
    versionId: string,
    action: AssetLocalAction,
  ): Promise<A.CollaborationResult<LocalAssetStatus | null>>
}
export const teamAssetChannels = {
  chooseSkill: "workbench:team-assets:choose-skill",
  saveProposal: "workbench:team-assets:save-proposal",
  list: "workbench:team-assets:list",
  read: "workbench:team-assets:read",
  versions: "workbench:team-assets:versions",
  readVersion: "workbench:team-assets:read-version",
  proposals: "workbench:team-assets:proposals",
  readProposal: "workbench:team-assets:read-proposal",
  submit: "workbench:team-assets:submit",
  withdrawProposal: "workbench:team-assets:withdraw-proposal",
  review: "workbench:team-assets:review",
  withdraw: "workbench:team-assets:withdraw",
  localStatus: "workbench:team-assets:local-status",
  localAction: "workbench:team-assets:local-action",
} as const

/** 当前会话的可观察消费事实；只带展示信息，不包含本机路径、headers/env或秘密摘要。 */
export type TeamAssetUseState = {
  assetId: string
  versionId: string
  title: string
  kind: "skill" | "mcp"
  stage: "unavailable" | "directory_delivered" | "body_delivered" | "configuration_delivered"
  message: string
}
