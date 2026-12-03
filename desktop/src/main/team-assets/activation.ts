/** 仅main持有的每轮资产快照；servers含已解密凭据，禁止跨IPC、日志或共享载荷。 */
import type { LocalAcpSessionSetup } from "@workbench/acp-runtime"
import type { TeamAssetVersion } from "@workbench/collaboration-client/types"
import type { TeamAssetUseState } from "../../shared/team-assets-host.js"
export type TeamAssetActivation = {
  selected: boolean
  skills: TeamAssetVersion[]
  servers: NonNullable<LocalAcpSessionSetup["mcpServers"]>
  states: TeamAssetUseState[]
  repositoryIds: string[]
}
