/**
 * 【功能定义】将统一 `PersonalRpcTransport` 适配为前端消费的强类型业务端口集。
 * 【协作边界】零传输协议细节；Web 与其他远程宿主共同复用，单点保证事件订阅与解绑语义。
 */
import type {
  PersonalAuthPort,
  PersonalAuthState,
  PersonalHost,
  PersonalRpcTransport,
  LocalConversationsHost,
  LocalDirectoryHost,
  LocalExecutionHost,
  LocalExecutionNotice,
  LocalFsBrowserHost,
  LocalTraceHost,
} from "@workbench/local-core/contracts"
import type { PersonalWorkbenchPorts } from "./contracts.js"

export function createPersonalRpcPorts(transport: PersonalRpcTransport): PersonalWorkbenchPorts {
  const subscribeEvent = <T>(
    match: (event: Parameters<Parameters<PersonalRpcTransport["subscribe"]>[0]>[0]) => T | undefined,
    listener: (payload: T) => void,
  ): (() => void) =>
    transport.subscribe(event => {
      const matched = match(event)
      if (matched !== undefined) listener(matched)
    })

  const auth: PersonalAuthPort = {
    getState: () => transport.invoke("auth.getState", undefined),
    refreshIdentity: () => transport.invoke("auth.refreshIdentity", undefined),
    listDemoUsers: () => transport.invoke("auth.listDemoUsers", undefined),
    signIn: userNo => transport.invoke("auth.signIn", { userNo }),
    signOut: () => transport.invoke("auth.signOut", undefined),
    onStateChanged: (listener: (state: PersonalAuthState) => void) =>
      subscribeEvent(e => (e.event === "auth:state" ? e.payload : undefined), listener),
  }

  const localConversations: LocalConversationsHost = {
    createLocalReference: input => transport.invoke("localConversations.createLocalReference", { input }),
    readLocalReference: referenceId => transport.invoke("localConversations.readLocalReference", { referenceId }),
    list: filter => transport.invoke("localConversations.list", { filter }),
    get: conversationId => transport.invoke("localConversations.get", { conversationId }),
    create: input => transport.invoke("localConversations.create", { input }),
    forkFromTurn: input => transport.invoke("localConversations.forkFromTurn", { input }),
    rename: (conversationId, title) => transport.invoke("localConversations.rename", { conversationId, title }),
    updateWorkspace: (conversationId, workspaceId) =>
      transport.invoke("localConversations.updateWorkspace", { conversationId, workspaceId }),
    updateBinding: (conversationId, patch) =>
      transport.invoke("localConversations.updateBinding", { conversationId, patch }),
    markPublished: (conversationId, binding) =>
      transport.invoke("localConversations.markPublished", { conversationId, binding }),
    markSharingStopped: (conversationId, stoppedAtMs) =>
      transport.invoke("localConversations.markSharingStopped", { conversationId, stoppedAtMs }),
    setArchived: (conversationId, archived) =>
      transport.invoke("localConversations.setArchived", { conversationId, archived }),
    setPinned: (conversationId, pinned) =>
      transport.invoke("localConversations.setPinned", { conversationId, pinned }),
    revealDirectory: conversationId => transport.invoke("localConversations.revealDirectory", { conversationId }),
    remove: conversationId => transport.invoke("localConversations.remove", { conversationId }),
    onChanged: listener =>
      subscribeEvent(e => (e.event === "localConversations:changed" ? e.payload : undefined), listener),
  }

  const localExecution: LocalExecutionHost = {
    listProviders: () => transport.invoke("localExecution.listProviders", undefined),
    inspectRuntime: scope =>
      transport.invoke("localExecution.inspectRuntime", scope !== undefined ? { scope } : undefined),
    authorizeDirectory: path => transport.invoke("localExecution.authorizeDirectory", { path }),
    authorizeAttachments: (kind, paths) => transport.invoke("localExecution.authorizeAttachments", { kind, paths }),
    promptQueue: (scope, action) => transport.invoke("localExecution.promptQueue", { scope, action }),
    steer: (scope, bindingId, turnId, input) =>
      transport.invoke("localExecution.steer", { scope, bindingId, turnId, input }),
    prepare: (scope, directory, providerId) =>
      transport.invoke("localExecution.prepare", { scope, directory, providerId }),
    confirmDirectory: scope => transport.invoke("localExecution.confirmDirectory", { scope }),
    stageImage: (scope, input) => transport.invoke("localExecution.stageImage", { scope, input }),
    readImage: (scope, imageId) => transport.invoke("localExecution.readImage", { scope, imageId }),
    removeStagedImage: (scope, imageId) => transport.invoke("localExecution.removeStagedImage", { scope, imageId }),
    send: (scope, bindingId, requestId, text, referenceIds, attachments, images) =>
      transport.invoke("localExecution.send", { scope, bindingId, requestId, text, referenceIds, attachments, images }),
    cancel: (scope, bindingId, turnId) =>
      transport.invoke("localExecution.cancel", { scope, bindingId, turnId }),
    answerPermission: (scope, bindingId, turnId, requestId, optionId) =>
      transport.invoke("localExecution.answerPermission", { scope, bindingId, turnId, requestId, optionId }),
    setMode: (scope, bindingId, modeId) =>
      transport.invoke("localExecution.setMode", { scope, bindingId, modeId }),
    setConfigOption: (scope, bindingId, configId, value) =>
      transport.invoke("localExecution.setConfigOption", { scope, bindingId, configId, value }),
    answerElicitation: (scope, bindingId, requestId, answer) =>
      transport.invoke("localExecution.answerElicitation", { scope, bindingId, requestId, answer }),
    codeCheckpoint: (scope, action) => transport.invoke("localExecution.codeCheckpoint", { scope, action }),
    onNotice: (listener: (notice: LocalExecutionNotice) => void) =>
      subscribeEvent(e => (e.event === "localExecution:notice" ? e.payload : undefined), listener),
  }

  const localDirectory: LocalDirectoryHost = {
    bindDirectory: (workspaceId, projectId, conversationKey, directoryPath) =>
      transport.invoke("localDirectory.bindDirectory", { workspaceId, projectId, conversationKey, directoryPath }),
    readDirectory: (workspaceId, projectId, conversationKey, action) =>
      transport.invoke("localDirectory.readDirectory", { workspaceId, projectId, conversationKey, action }),
  }

  const personal: PersonalHost = {
    load: key => transport.invoke("personal.load", { key }),
    save: (key, revision, value) => transport.invoke("personal.save", { key, revision, value }),
    renameConversation: (key, title) => transport.invoke("personal.renameConversation", { key, title }),
    onCloseRequested: () => () => {},
  }

  const fsBrowser: LocalFsBrowserHost = {
    list: (path, mode) => transport.invoke("fsBrowser.list", { path, mode }),
  }

  const trace: LocalTraceHost = {
    load: conversationId => transport.invoke("trace.load", { conversationId }),
    onUpdated: listener =>
      subscribeEvent(e => (e.event === "trace:updated" ? e.payload : undefined), listener),
  }

  return { auth, localConversations, localExecution, localDirectory, personal, fsBrowser, trace }
}
