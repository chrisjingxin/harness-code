/** 通用会话条目、目录分组与应用注入的操作。 */
import type { ReactNode } from "react"
import type { ContextMenuItem } from "../layout/index.js"

export type SessionSidebarEntry = {
  readonly conversationId: string
  readonly title: string
  readonly timeLabel: string
  readonly status: "idle" | "running" | "waiting_approval" | "error"
  readonly badge?: { readonly text: string; readonly tone?: "neutral" | "accent" | "warn" | "danger" }
  readonly statusLabel?: string
  readonly deleteDisabledReason?: string
  readonly pinned?: boolean
  readonly archived?: boolean
  readonly directoryLabel?: string
  readonly hasDirectory?: boolean
}
export type SessionDirectoryGroup<Entry = SessionSidebarEntry> = {
  readonly directoryKey: string
  readonly directoryPath: string | null
  readonly label: string
  readonly records: readonly Entry[]
}
export type SessionSidebarActions<Entry extends SessionSidebarEntry = SessionSidebarEntry> = {
  createSession?(): void;
  selectSession?(conversationId: string): void;
  renameSession?(conversationId: string, title: string): Promise<string | null>;
  pinSession?(conversationId: string, pinned: boolean): Promise<string | null>;
  archiveSession?(conversationId: string): Promise<string | null>;
  restoreSession?(conversationId: string): Promise<string | null>;
  deleteSession?(conversationId: string): Promise<string | null>;
  copySessionMarkdown?(conversationId: string): Promise<string | null>;
  copyDirectoryPath?(conversationId: string): Promise<string | null>;
  revealDirectory?(conversationId: string): Promise<string | null>;
  archiveGroup?(conversationIds: readonly string[]): Promise<string | null>;
  deleteGroup?(conversationIds: readonly string[]): Promise<string | null>;
  newSessionInDirectory?(directoryPath: string): void;
  setIncludeArchived?(include: boolean): void;
  setSearch?(text: string): void;
  getExtraSessionMenuItems?(entry: Entry): readonly ContextMenuItem[]
}

export type SessionDirectorySidebarProps<Entry extends SessionSidebarEntry = SessionSidebarEntry> = {
  readonly groups: readonly SessionDirectoryGroup<Entry>[]
  readonly pinnedEntries?: readonly Entry[]
  readonly archivedEntries?: readonly Entry[]
  readonly selectedSessionId: string | null
  readonly landingSessionId?: string | null
  readonly search: string
  readonly includeArchived?: boolean
  readonly visible?: boolean
  readonly sectionTitle?: string
  readonly newSessionLabel?: string
  readonly newSessionActive?: boolean
  readonly searchLabel?: string
  readonly searchPlaceholder?: string
  readonly emptyMessage?: ReactNode
  readonly noResultsMessage?: string
  readonly headerSlot?: ReactNode
  readonly footerSlot?: ReactNode
  readonly actions: SessionSidebarActions<Entry>
}
