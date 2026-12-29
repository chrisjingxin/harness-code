/**
 * 【功能定义】个人工作台最小账号认证与模型凭据注入端口契约。
 * 【协作边界】剥离团队 Workspace/角色字段，使 Web 个人版与 Desktop 个人轨共用同一认证状态机。
 */
import type { LocalResult } from "./result.js"

/** 最小个人账号资料（与团队 UserSummary 字段结构兼容，不要求团队字段存在）。 */
export interface PersonalAccountProfile {
  readonly id: string
  readonly userNo: string
  readonly userName: string
  readonly photo: string
  readonly orgId?: string
  readonly orgNo?: string
  readonly orgName?: string
  readonly orgPathName?: string
}

/** 个人端登录状态；断网保留上次已知身份用于只读续用提示，`standaloneLocal` 标识纯本地免登模式。 */
export type PersonalAuthState =
  | { readonly status: "signedOut"; readonly reason?: "expired"; readonly standaloneLocal?: boolean }
  | { readonly status: "loading"; readonly standaloneLocal?: boolean }
  | { readonly status: "signedIn"; readonly user: PersonalAccountProfile; readonly standaloneLocal?: boolean }
  | {
      readonly status: "connectionError"
      readonly lastKnownUser: PersonalAccountProfile | null
      readonly error: { readonly message: string }
      readonly standaloneLocal?: boolean
    }

/** 前端消费的窄认证端口；由 Web HTTP/RPC 或 Desktop CollaborationHost 适配提供。 */
export interface PersonalAuthPort {
  getState(): Promise<LocalResult<PersonalAuthState>>
  refreshIdentity(): Promise<LocalResult<PersonalAccountProfile>>
  listDemoUsers?(): Promise<LocalResult<{ readonly users: readonly PersonalAccountProfile[] }>>
  signIn(userNo: string): Promise<LocalResult<PersonalAccountProfile>>
  signOut(): Promise<LocalResult<null>>
  onStateChanged(listener: (state: PersonalAuthState) => void): () => void
}

/** 本机核心后端读取的当前已认证账号快照（offline=true 时只允许读取本机已授权范围）。 */
export interface LocalIdentitySnapshot {
  readonly generation: number
  readonly accountId: string
  readonly workspaces: readonly string[]
  readonly offline: boolean
}

/** 后端引擎依赖的纯身份来源抽象；Web 单机与 Desktop 各自实现。 */
export interface LocalIdentityProvider {
  personalIdentity(): LocalIdentitySnapshot | null
  onStateChanged(listener: () => void): () => void
}

/** 登录后为 Harness Code 等 Agent 进程注入账号级模型环境变量/网关凭据的钩子。 */
export interface ModelAuthProvider {
  resolveAgentEnv(accountId: string): Promise<Readonly<Record<string, string>>> | Readonly<Record<string, string>>
}
