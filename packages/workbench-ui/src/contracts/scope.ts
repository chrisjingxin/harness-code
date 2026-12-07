/** 仅会话标识必填。应用可按身份域、用户和上下文进一步隔离显示状态。 */
export interface ConversationScope {
  readonly conversationId: string
  readonly namespace?: string
  readonly ownerId?: string
  readonly contextId?: string
}

/** 目录浏览状态的保存范围，由应用在目录切换时更新。 */
export interface DirectoryScope {
  readonly directoryId: string
  readonly namespace?: string
  readonly ownerId?: string
  readonly contextId?: string
}

/** 文件动作的路由标识；存在多个根目录时可额外提供根标识。 */
export interface ConversationFileTarget {
  readonly targetId: string
  readonly rootId?: string
}
