/**
 * 【功能定义】`@workbench/local-core` Node 引擎公开主入口。
 * 【协作边界】零 Electron、零 `@workbench/collaboration-client`、零特定 Agent 硬编码；
 *           可供 Electron 主进程与 Web 个人本地服务共同装配。
 */
export * from "./contracts/index.js"

export * from "./workspace/index.js"
export * from "./workspace/checkpoints.js"
export { digest } from "./workspace/git-command.js"
export * from "./workspace/fs-browser.js"

export * from "./storage/data-dir-lock.js"
export * from "./storage/local-conversation-store.js"
export * from "./storage/local-directory-grants.js"
export * from "./storage/local-image-store.js"
export * from "./storage/local-reference-store.js"
export * from "./storage/memory-files.js"
export * from "./storage/personal-store.js"

export * from "./execution/meta-adapter.js"
export * from "./execution/local-acp-host.js"
export * from "./execution/local-directory-host.js"
export * from "./execution/local-execution-coordinator.js"

export * from "./trace/parser.js"
export * from "./trace/service.js"

export * from "./rpc/dispatcher.js"
