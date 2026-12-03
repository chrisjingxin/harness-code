import type { KnowledgeDraftsHost } from "../shared/index.js"
/** 隔离桥只转发固定桌面/身份方法；不向页面暴露 Electron 事件、IPC 对象或 Node。 */
import { contextBridge, ipcRenderer } from "electron"
import { createTeamAssetsHost } from "./team-assets-api.js"
import { createSearchHost } from "./search-api.js"

import type { CollaborationHost, IdentityState } from "@workbench/collaboration-client/types"
import type {
  CollaborationAppsHost, DesktopHost, LocalConversationsHost, LocalDirectoryHost,
  OrganizationHost, PersonalHost, ProjectConversationHost, WindowState, WorkbenchContextHost, WorkbenchDeepLinkEvent,
} from "../shared/index.js"
import { createInboxHost } from "./inbox-api.js"
import { createLocalExecutionHost } from "./local-execution-api.js"
import { createProjectUpdatesHost } from "./project-updates-api.js"
import { createAttachmentHost } from "./attachments-api.js"

contextBridge.exposeInMainWorld("teamAssets", createTeamAssetsHost(ipcRenderer))
contextBridge.exposeInMainWorld("search", createSearchHost(ipcRenderer))
contextBridge.exposeInMainWorld("attachments", createAttachmentHost(ipcRenderer))

const host: DesktopHost = {
  chooseDirectory: () => ipcRenderer.invoke("workbench:choose-directory"),
  chooseFiles: () => ipcRenderer.invoke("workbench:choose-files"),
  chooseContextDirectories: () => ipcRenderer.invoke("workbench:choose-context-directories"),
  getWindowState: () => ipcRenderer.invoke("workbench:get-window-state"),
  setThemeMode: mode => ipcRenderer.invoke("workbench:set-theme-mode", mode),
  adjustZoom: action => ipcRenderer.invoke("workbench:adjust-zoom", action),
  copyText: text => ipcRenderer.invoke("workbench:copy-text", text),
  openExternal: href => ipcRenderer.invoke("workbench:open-external", href),
  onWindowStateChanged: listener => {
    const receive = (_event: unknown, state: WindowState) => listener(state)
    ipcRenderer.on("workbench:window-state", receive)
    return () => { ipcRenderer.removeListener("workbench:window-state", receive) }
  },
  consumePendingDeepLink: () => ipcRenderer.invoke("workbench:consume-deep-link"),
  onDeepLink: listener => {
    const receive = (_event: unknown, event: WorkbenchDeepLinkEvent) => listener(event)
    ipcRenderer.on("workbench:deep-link", receive)
    return () => { ipcRenderer.removeListener("workbench:deep-link", receive) }
  },
}
contextBridge.exposeInMainWorld("workbench", host)

const collaboration: CollaborationHost = {
  refreshIdentity: () => ipcRenderer.invoke("collaboration:refresh-identity"),
  getWorkspaceAccess: workspace => ipcRenderer.invoke("workspace:access", workspace),
  addWorkspaceMember: (workspace, request) => ipcRenderer.invoke("workspace:add-member", workspace, request),
  changeWorkspaceRole: (workspace, user, request) => ipcRenderer.invoke("workspace:role", workspace, user, request),
  previewWorkspaceRemoval: (workspace, user, after = null, version) => ipcRenderer.invoke("workspace:removal-preview", workspace, user, after, version),
  removeWorkspaceMember: (workspace, user, request) => ipcRenderer.invoke("workspace:remove", workspace, user, request),
  getState: () => ipcRenderer.invoke("collaboration:get-state"),
  listDemoUsers: () => ipcRenderer.invoke("collaboration:demo-users"),
  signIn: userNo => ipcRenderer.invoke("collaboration:sign-in", userNo),
  signOut: () => ipcRenderer.invoke("collaboration:sign-out"),
  listMembers: id => ipcRenderer.invoke("collaboration:members", id),
  onStateChanged: listener => {
    const receive = (_event: unknown, state: IdentityState) => listener(state)
    ipcRenderer.on("collaboration:state", receive)
    return () => { ipcRenderer.removeListener("collaboration:state", receive) }
  },
}
contextBridge.exposeInMainWorld("collaboration", collaboration)

const projectConversations: ProjectConversationHost = {
  listConversations: (workspaceId, projectId, query) => ipcRenderer.invoke("workbench:project-conversations:list", workspaceId, projectId, query),
  registerConversation: (workspaceId, projectId, request) => ipcRenderer.invoke("workbench:project-conversations:register", workspaceId, projectId, request),
  getConversation: (workspaceId, projectId, conversationId) => ipcRenderer.invoke("workbench:project-conversations:get", workspaceId, projectId, conversationId),
  readHistory: (workspaceId, projectId, conversationId, afterSequence, limit) => ipcRenderer.invoke("workbench:project-conversations:history", workspaceId, projectId, conversationId, afterSequence, limit),
  stopSharing: (workspaceId, projectId, conversationId) => ipcRenderer.invoke("workbench:project-conversations:stop-sharing", workspaceId, projectId, conversationId),
}
contextBridge.exposeInMainWorld("projectConversations", projectConversations)

const localConversations: LocalConversationsHost = {
  createLocalReference: input => ipcRenderer.invoke("workbench:local-conversations:create-reference", input),
  readLocalReference: referenceId => ipcRenderer.invoke("workbench:local-conversations:read-reference", referenceId),
  list: filter => ipcRenderer.invoke("workbench:local-conversations:list", filter),
  get: conversationId => ipcRenderer.invoke("workbench:local-conversations:get", conversationId),
  create: input => ipcRenderer.invoke("workbench:local-conversations:create", input),
  rename: (conversationId, title) => ipcRenderer.invoke("workbench:local-conversations:rename", conversationId, title),
  updateWorkspace: (conversationId, workspaceId) => ipcRenderer.invoke("workbench:local-conversations:update-workspace", conversationId, workspaceId),
  updateBinding: (conversationId, patch) => ipcRenderer.invoke("workbench:local-conversations:update-binding", conversationId, patch),
  markPublished: (conversationId, binding) => ipcRenderer.invoke("workbench:local-conversations:mark-published", conversationId, binding),
  markSharingStopped: (conversationId, stoppedAtMs) => ipcRenderer.invoke("workbench:local-conversations:mark-sharing-stopped", conversationId, stoppedAtMs),
  setArchived: (conversationId, archived) => ipcRenderer.invoke("workbench:local-conversations:set-archived", conversationId, archived),
  setPinned: (conversationId, pinned) => ipcRenderer.invoke("workbench:local-conversations:set-pinned", conversationId, pinned),
  revealDirectory: conversationId => ipcRenderer.invoke("workbench:local-conversations:reveal-directory", conversationId),
  remove: conversationId => ipcRenderer.invoke("workbench:local-conversations:remove", conversationId),
  onChanged: listener => {
    const receive = (_event: unknown, payload: { readonly conversationId: string }) => listener(payload)
    ipcRenderer.on("workbench:local-conversations:changed", receive)
    return () => { ipcRenderer.removeListener("workbench:local-conversations:changed", receive) }
  },
}
contextBridge.exposeInMainWorld("localConversations", localConversations)

const workbenchContext: WorkbenchContextHost = {
  readMemory: (scope, document) => ipcRenderer.invoke("workbench:context:read-memory", scope, document),
  updateMemory: (scope, input) => ipcRenderer.invoke("workbench:context:update-memory", scope, input),
}
contextBridge.exposeInMainWorld("workbenchContext", workbenchContext)
const knowledgeDrafts:KnowledgeDraftsHost={
  source:scope=>ipcRenderer.invoke("workbench:knowledge-drafts:source",scope),
  start:(scope,input)=>ipcRenderer.invoke("workbench:knowledge-drafts:start",scope,input),
  read:id=>ipcRenderer.invoke("workbench:knowledge-drafts:read",id),
  cancel:id=>ipcRenderer.invoke("workbench:knowledge-drafts:cancel",id),
  release:id=>ipcRenderer.invoke("workbench:knowledge-drafts:release",id),
  answerPermission:(id,requestId,optionId)=>ipcRenderer.invoke("workbench:knowledge-drafts:permission",id,requestId,optionId),
  answerElicitation:(id,requestId,answer)=>ipcRenderer.invoke("workbench:knowledge-drafts:elicitation",id,requestId,answer),
  onState:listener=>{const handler=(_event:unknown,state:Parameters<typeof listener>[0])=>listener(state);ipcRenderer.on("workbench:knowledge-drafts:state",handler);return()=>ipcRenderer.removeListener("workbench:knowledge-drafts:state",handler)},
}
contextBridge.exposeInMainWorld("knowledgeDrafts",knowledgeDrafts)


const collaborationApps: CollaborationAppsHost = {
  createSnapshot: (workspaceId, projectId, request) => ipcRenderer.invoke("workbench:collaboration-apps:createSnapshot", workspaceId, projectId, request),
  readSnapshot: (workspaceId, projectId, snapshotId) => ipcRenderer.invoke("workbench:collaboration-apps:readSnapshot", workspaceId, projectId, snapshotId),
  listTasks: (workspaceId, projectId, afterId) => ipcRenderer.invoke("workbench:collaboration-apps:listTasks", workspaceId, projectId, afterId),
  readTask: (workspaceId, projectId, taskId) => ipcRenderer.invoke("workbench:collaboration-apps:readTask", workspaceId, projectId, taskId),
  listTaskSubmissions: (workspaceId, projectId, taskId, afterNumber) => ipcRenderer.invoke("workbench:collaboration-apps:listTaskSubmissions", workspaceId, projectId, taskId, afterNumber),
  readTaskSubmission: (workspaceId, projectId, taskId, submissionId) => ipcRenderer.invoke("workbench:collaboration-apps:readTaskSubmission", workspaceId, projectId, taskId, submissionId),
  prepareTaskDelivery: (workspaceId, projectId, taskId, selection) => ipcRenderer.invoke("workbench:collaboration-apps:prepareTaskDelivery", workspaceId, projectId, taskId, selection),
  createTask: (workspaceId, projectId, request) => ipcRenderer.invoke("workbench:collaboration-apps:createTask", workspaceId, projectId, request),
  editTask: (workspaceId, projectId, taskId, request) => ipcRenderer.invoke("workbench:collaboration-apps:editTask", workspaceId, projectId, taskId, request),
  transitionTask: (workspaceId, projectId, taskId, request) => ipcRenderer.invoke("workbench:collaboration-apps:transitionTask", workspaceId, projectId, taskId, request),
  linkTaskConversation: (workspaceId, projectId, taskId, request) => ipcRenderer.invoke("workbench:collaboration-apps:linkTaskConversation", workspaceId, projectId, taskId, request),
  listKnowledge: (workspaceId, query, afterId, options) => ipcRenderer.invoke("workbench:collaboration-apps:listKnowledge", workspaceId, query, afterId, options),
  readKnowledge: (workspaceId, knowledgeId) => ipcRenderer.invoke("workbench:collaboration-apps:readKnowledge", workspaceId, knowledgeId),
  createKnowledge: (workspaceId, request) => ipcRenderer.invoke("workbench:collaboration-apps:createKnowledge", workspaceId, request),
  editKnowledge: (workspaceId, knowledgeId, request) => ipcRenderer.invoke("workbench:collaboration-apps:editKnowledge", workspaceId, knowledgeId, request),
  archiveKnowledge: (workspaceId, knowledgeId, expectedVersion, requestId) => ipcRenderer.invoke("workbench:collaboration-apps:archiveKnowledge", workspaceId, knowledgeId, expectedVersion, requestId),
  listKnowledgeVersions: (workspaceId, knowledgeId, afterId) => ipcRenderer.invoke("workbench:collaboration-apps:listKnowledgeVersions", workspaceId, knowledgeId, afterId),
  readKnowledgeVersion: (workspaceId, knowledgeId, versionId) => ipcRenderer.invoke("workbench:collaboration-apps:readKnowledgeVersion", workspaceId, knowledgeId, versionId),
  createKnowledgeProposal: (workspaceId, request) => ipcRenderer.invoke("workbench:collaboration-apps:createKnowledgeProposal", workspaceId, request),
  listKnowledgeProposals: (workspaceId, view, status, afterId) => ipcRenderer.invoke("workbench:collaboration-apps:listKnowledgeProposals", workspaceId, view, status, afterId),
  readKnowledgeProposal: (workspaceId, proposalId, afterId) => ipcRenderer.invoke("workbench:collaboration-apps:readKnowledgeProposal", workspaceId, proposalId, afterId),
  editKnowledgeProposal: (workspaceId, proposalId, request) => ipcRenderer.invoke("workbench:collaboration-apps:editKnowledgeProposal", workspaceId, proposalId, request),
  submitKnowledgeProposal: (workspaceId, proposalId, request) => ipcRenderer.invoke("workbench:collaboration-apps:submitKnowledgeProposal", workspaceId, proposalId, request),
  withdrawKnowledgeProposal: (workspaceId, proposalId, request) => ipcRenderer.invoke("workbench:collaboration-apps:withdrawKnowledgeProposal", workspaceId, proposalId, request),
  reviewKnowledgeProposal: (workspaceId, proposalId, request) => ipcRenderer.invoke("workbench:collaboration-apps:reviewKnowledgeProposal", workspaceId, proposalId, request),
  readKnowledgeFeedback: (workspaceId, knowledgeId, versionId) => ipcRenderer.invoke("workbench:collaboration-apps:readKnowledgeFeedback", workspaceId, knowledgeId, versionId),
  setKnowledgeFeedback: (workspaceId, knowledgeId, versionId, request) => ipcRenderer.invoke("workbench:collaboration-apps:setKnowledgeFeedback", workspaceId, knowledgeId, versionId, request),
  listKnowledgeReviews: (workspaceId, afterId) => ipcRenderer.invoke("workbench:collaboration-apps:listKnowledgeReviews", workspaceId, afterId),
  readKnowledgeReview: (workspaceId, knowledgeId, afterId) => ipcRenderer.invoke("workbench:collaboration-apps:readKnowledgeReview", workspaceId, knowledgeId, afterId),
  confirmKnowledgeReview: (workspaceId, knowledgeId, request) => ipcRenderer.invoke("workbench:collaboration-apps:confirmKnowledgeReview", workspaceId, knowledgeId, request),
}
contextBridge.exposeInMainWorld("collaborationApps", collaborationApps)
contextBridge.exposeInMainWorld("projectUpdates", createProjectUpdatesHost(ipcRenderer))
contextBridge.exposeInMainWorld("inbox", createInboxHost(ipcRenderer))

const localDirectory: LocalDirectoryHost = {
  bindDirectory: (workspaceId, projectId, conversationKey, directoryPath) =>
    ipcRenderer.invoke("workbench:local-directory:bind", workspaceId, projectId, conversationKey, directoryPath),
  readDirectory: (workspaceId, projectId, conversationKey, action) =>
    ipcRenderer.invoke("workbench:local-directory:read", workspaceId, projectId, conversationKey, action),
}
contextBridge.exposeInMainWorld("localDirectory", localDirectory)
contextBridge.exposeInMainWorld("localExecution", createLocalExecutionHost(ipcRenderer))

const organization: OrganizationHost = {
  createRepository: (workspace, request) => ipcRenderer.invoke("workspace:create-repository", workspace, request),
  updateRepository: (workspace, repository, request) => ipcRenderer.invoke("workspace:update-repository", workspace, repository, request),
  listProjects: workspaceId => ipcRenderer.invoke("organization:list-projects", workspaceId),
  createProject: (workspaceId, request) => ipcRenderer.invoke("organization:create-project", workspaceId, request),
  getProject: (workspaceId, projectId) => ipcRenderer.invoke("organization:get-project", workspaceId, projectId),
  updateProject: (workspaceId, projectId, request) => ipcRenderer.invoke("organization:update-project", workspaceId, projectId, request),
  addMember: (workspaceId, projectId, request) => ipcRenderer.invoke("organization:add-member", workspaceId, projectId, request),
  removeMember: (workspaceId, projectId, userId) => ipcRenderer.invoke("organization:remove-member", workspaceId, projectId, userId),
  listRepositories: workspaceId => ipcRenderer.invoke("organization:list-repositories", workspaceId),
  linkRepository: (workspaceId, projectId, repositoryId) => ipcRenderer.invoke("organization:link-repository", workspaceId, projectId, repositoryId),
  unlinkRepository: (workspaceId, projectId, repositoryId) => ipcRenderer.invoke("organization:unlink-repository", workspaceId, projectId, repositoryId),
}
contextBridge.exposeInMainWorld("organization", organization)

let closeListener: (() => Promise<boolean>) | null = null
ipcRenderer.on("personal:prepare-close", (_event: unknown, request: string) => {
  void (async () => {
    let ready = true
    try { if (closeListener) ready = await closeListener() } catch { ready = false }
    await ipcRenderer.invoke("personal:close-ready", request, ready)
  })()
})
const personal: PersonalHost = {
  load: key => ipcRenderer.invoke("personal:load", key),
  save: (key, revision, value) => ipcRenderer.invoke("personal:save", key, revision, value),
  renameConversation: (key, title) => ipcRenderer.invoke("personal:rename-conversation", key, title),
  onCloseRequested: listener => {
    closeListener = listener
    return () => { if (closeListener === listener) closeListener = null }
  },
}
contextBridge.exposeInMainWorld("personal", personal)
