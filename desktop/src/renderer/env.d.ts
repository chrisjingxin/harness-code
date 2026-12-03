import type { CollaborationHost } from "@workbench/collaboration-client/types"
import type {
  KnowledgeDraftsHost, CollaborationAppsHost, DesktopHost, DesktopLocalExecutionHost, InboxHost, LocalConversationsHost, LocalDirectoryHost, OrganizationHost, PersonalHost,
  ProjectConversationHost, ProjectUpdatesHost, WorkbenchContextHost, AttachmentHost,
} from "../shared/index.js"

declare module "*.jpg" {
  const src: string
  export default src
}

declare global {
  interface Window {
    search: import("../shared/search-host.js").SearchHost
    workbench: DesktopHost
    collaboration: CollaborationHost
    collaborationApps: CollaborationAppsHost
    teamAssets: import("../shared/team-assets-host.js").TeamAssetsHost
    attachments: AttachmentHost
    projectUpdates: ProjectUpdatesHost
    inbox?: InboxHost
    projectConversations: ProjectConversationHost
    localConversations: LocalConversationsHost
    localDirectory: LocalDirectoryHost
    localExecution: DesktopLocalExecutionHost
    knowledgeDrafts: KnowledgeDraftsHost
    workbenchContext: WorkbenchContextHost
    personal: PersonalHost
    organization: OrganizationHost
  }
}
