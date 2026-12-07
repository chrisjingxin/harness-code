/** 用户查看及回退本机轮次变更所需的纯数据。 */
/** 轮次快照只在本机解析，页面只提交轮次、文件或确认凭据。 */
export type CodeCheckpointAction =
  | { kind: "history" }
  | { kind: "changes"; turnId: string }
  | { kind: "diff"; turnId: string; path: string }
  | { kind: "preview"; turnId: string; target: "base" | "post" | "guard"; guardId?: string }
  | { kind: "restore"; token: string }

export type CodeCheckpointFileChange = {
  readonly path: string
  readonly oldPath?: string
  readonly added: number | null
  readonly removed: number | null
}

export type CodeCheckpointTurn = {
  turnId: string
  ordinal: number
  createdAtMs: number
  status: "completed" | "cancelled" | "failed"
  unavailable?: string
  files?: readonly CodeCheckpointFileChange[]
  guards: readonly { id: string; createdAtMs: number }[]
}

export type CodeCheckpointReply =
  | { kind: "history"; turns: readonly CodeCheckpointTurn[]; restoreBlocked?: string }
  | { kind: "changes"; files: readonly CodeCheckpointFileChange[] }
  | { kind: "diff"; text: string; truncated: boolean }
  | { kind: "preview"; token: string; paths: readonly string[] }
  | { kind: "restored"; paths: readonly string[]; failure?: string }
