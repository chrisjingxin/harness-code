/** 不依赖 React 运行时的会话排序、分组、筛选与菜单规划。 */
import { directoryBasename } from "../common/formatters.js"
import type { ContextMenuItem } from "../layout/index.js"
import type { SessionSidebarEntry, SessionDirectoryGroup, SessionSidebarActions } from "./types.js"

/** 归档优先于置顶，时间相同按会话标识稳定排序。 */
export function partitionSessions<Entry extends { conversationId: string; pinnedAtMs?: number; archivedAtMs?: number }>(
  records: readonly Entry[],
) {
  const pinned: Entry[] = []
  const sessions: Entry[] = []
  const archived: Entry[] = []
  for (const record of records) {
    if (record.archivedAtMs !== undefined) {
      archived.push(record)
    } else if (record.pinnedAtMs !== undefined) {
      pinned.push(record)
    } else {
      sessions.push(record)
    }
  }
  pinned.sort((a, b) => (b.pinnedAtMs ?? 0) - (a.pinnedAtMs ?? 0) || b.conversationId.localeCompare(a.conversationId))
  archived.sort((a, b) => (b.archivedAtMs ?? 0) - (a.archivedAtMs ?? 0) || b.conversationId.localeCompare(a.conversationId))
  return { pinned, sessions, archived }
}

/** 按最近更新时间分组，缺少目录的会话集中展示。 */
export function groupSessionsByDirectory<Entry extends { conversationId: string; directoryPath?: string | null; updatedAtMs?: number }>(
  records: readonly Entry[],
): readonly SessionDirectoryGroup<Entry>[] {
  const sorted = [...records].sort(
    (a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0) || b.conversationId.localeCompare(a.conversationId),
  )
  const groups = new Map<string, { directoryPath: string | null; label: string; records: Entry[] }>()
  for (const record of sorted) {
    const dir = record.directoryPath?.trim() || null
    const key = dir ?? "__unset__"
    const existing = groups.get(key)
    if (existing) {
      existing.records.push(record)
    } else {
      groups.set(key, {
        directoryPath: dir,
        label: dir ? directoryBasename(dir) || dir : "未设置目录",
        records: [record],
      })
    }
  }
  return [...groups.entries()].map(([directoryKey, value]) => ({
    directoryKey,
    directoryPath: value.directoryPath,
    label: value.label,
    records: value.records,
  }))
}

/** 搜索同时匹配目录和标题，应用决定已归档会话是否参与。 */
export function filterSessionSidebar<Entry extends SessionSidebarEntry>(
  groups: readonly SessionDirectoryGroup<Entry>[],
  pinned: readonly Entry[],
  archived: readonly Entry[],
  search: string,
  includeArchived: boolean,
) {
  const query = search.trim().toLocaleLowerCase()
  const matches = (title: string) => title.toLocaleLowerCase().includes(query)
  const matchesEntry = (entry: Entry) => matches(entry.title) || matches(entry.directoryLabel ?? "")
  return {
    query,
    groups: groups.map(group => ({
      ...group,
      records: matches(group.label) ? group.records : group.records.filter(matchesEntry),
    })).filter(group => group.records.length > 0),
    pinned: pinned.filter(matchesEntry),
    archived: !query || includeArchived ? archived.filter(matchesEntry) : [],
  }
}

export type SessionMenuActionId =
  | "rename"
  | "pin"
  | "copy-markdown"
  | "copy-directory"
  | "reveal-directory"
  | "archive"
  | "restore"
  | "delete";

export type SessionMenuPlanItem = {
  readonly id: SessionMenuActionId;
  readonly label: string;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
  readonly separatorBefore?: boolean;
};

/** 应用声明可用操作，运行或等待批准时禁止归档与删除。 */
export function planSessionMenu<Entry extends SessionSidebarEntry>(
  entry: Entry,
  actions: SessionSidebarActions<Entry>,
): readonly (SessionMenuPlanItem | ContextMenuItem)[] {
  const running = entry.status === "running" || entry.status === "waiting_approval";
  const archived = entry.archived === true;
  const hasDirectory = entry.hasDirectory === true;
  const items: (SessionMenuPlanItem | ContextMenuItem)[] = [];

  if (actions.renameSession) {
    items.push({ id: "rename", label: "重命名" });
  }
  if (!archived && actions.pinSession) {
    items.push({ id: "pin", label: entry.pinned ? "取消置顶" : "置顶" });
  }
  if (actions.copySessionMarkdown) {
    items.push({ id: "copy-markdown", label: "复制为 Markdown", separatorBefore: items.length > 0 });
  }
  if (hasDirectory && actions.copyDirectoryPath) {
    items.push({ id: "copy-directory", label: "复制目录路径" });
  }
  if (hasDirectory && actions.revealDirectory) {
    items.push({ id: "reveal-directory", label: "在文件管理器中显示" });
  }
  items.push(...(actions.getExtraSessionMenuItems?.(entry) ?? []));
  if (!archived && actions.archiveSession) {
    items.push({
      id: "archive",
      label: "归档",
      separatorBefore: items.length > 0,
      disabled: running,
      disabledReason: running ? "会话正在运行，请先停止" : undefined,
    });
  }
  if (archived && actions.restoreSession) {
    items.push({ id: "restore", label: "取消归档", separatorBefore: items.length > 0 });
  }
  if (actions.deleteSession) {
    const blocked = entry.deleteDisabledReason;
    items.push({
      id: "delete",
      label: "删除",
      danger: true,
      separatorBefore: items.length > 0,
      disabled: running || Boolean(blocked),
      disabledReason: running
        ? "会话正在运行，请先停止"
        : blocked,
    });
  }
  return items;
}

/** 目录分组「更多」菜单的动作标识。 */
export type DirectoryGroupMenuActionId =
  | "new-in-directory"
  | "copy-directory"
  | "reveal-directory"
  | "archive-group"
  | "delete-group";

export type DirectoryGroupMenuPlanItem = {
  readonly id: DirectoryGroupMenuActionId;
  readonly label: string;
  readonly danger?: boolean;
  readonly separatorBefore?: boolean;
};

/**
 * 规划目录分组标题行「更多」菜单项（Spec 第 6.3 节）：
 * 「未设置目录」分组不含目录相关前三项；归档/删除整组要求组内至少一条会话。
 */
export function planDirectoryGroupMenu<Entry extends SessionSidebarEntry>(
  group: SessionDirectoryGroup<Entry>,
  actions: SessionSidebarActions<Entry>,
): readonly DirectoryGroupMenuPlanItem[] {
  const items: DirectoryGroupMenuPlanItem[] = [];
  const hasDirectory = group.directoryPath !== null;
  const firstConversationId = group.records[0]?.conversationId;
  if (hasDirectory && actions.newSessionInDirectory) {
    items.push({ id: "new-in-directory", label: "在此目录新建会话" });
  }
  if (hasDirectory && firstConversationId && actions.copyDirectoryPath) {
    items.push({ id: "copy-directory", label: "复制目录路径", separatorBefore: items.length > 0 });
  }
  if (hasDirectory && firstConversationId && actions.revealDirectory) {
    items.push({ id: "reveal-directory", label: "在文件管理器中显示" });
  }
  if (group.records.length > 0 && actions.archiveGroup) {
    items.push({ id: "archive-group", label: "归档整组", separatorBefore: items.length > 0 });
  }
  if (group.records.length > 0 && actions.deleteGroup) {
    items.push({ id: "delete-group", label: "删除整组会话", danger: true, separatorBefore: items.length > 0 });
  }
  return items;
}

