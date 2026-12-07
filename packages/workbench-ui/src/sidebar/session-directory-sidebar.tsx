/** 按目录组织会话，提供置顶、归档、过滤和操作菜单。数据由应用保存。 */
import {
  IconArchive, IconChevronDown, IconCopy, IconDots, IconFolder, IconFolderOpen,
  IconPencil, IconPin, IconPlus, IconRestore, IconSearch, IconTrash,
} from "@tabler/icons-react"
import { useEffect, useRef, useState } from "react"
import type { ReactElement, ReactNode } from "react"
import { ConfirmDialog, ContextMenu, RenameDialog, type ContextMenuItem } from "../layout/index.js"
import { filterSessionSidebar, planSessionMenu, planDirectoryGroupMenu } from "./model.js"
import type { SessionMenuActionId, DirectoryGroupMenuActionId } from "./model.js"
import type { SessionSidebarEntry, SessionDirectoryGroup, SessionDirectorySidebarProps } from "./types.js"

/** 跳转目标出现后滚动到该会话。 */
export function useSessionLanding(ref: { current: HTMLButtonElement | null }, landing?: boolean) {
  useEffect(() => {
    if (!landing) return;
    const reduce = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    ref.current?.scrollIntoView?.({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
  }, [landing, ref]);
}

function SessionRow({
  entry,
  active,
  landing,
  select,
  canOpenMenu,
  onOpenMenu,
}: {
  entry: SessionSidebarEntry;
  active: boolean;
  landing?: boolean;
  select?: (conversationId: string) => void;
  canOpenMenu: boolean;
  onOpenMenu: (x: number, y: number) => void;
}) {
  const rowRef = useRef<HTMLButtonElement>(null);
  useSessionLanding(rowRef, landing);

  return (
    <div
      className="pnav-session-row"
      onContextMenu={canOpenMenu ? (event) => {
        event.preventDefault();
        event.stopPropagation();
        onOpenMenu(event.clientX, event.clientY);
      } : undefined}
    >
      <button
        ref={rowRef}
        type="button"
        className={`sess-item pnav-session${active ? " is-active" : ""}${landing ? " is-landing" : ""}`}
        title={entry.title}
        data-active={active}
        aria-current={active ? "page" : undefined}
        onClick={() => select?.(entry.conversationId)}
      >
        <span className="sr-top">
          <span className="sess-title pnav-ellipsis">{entry.title}</span>
        </span>
        <span className="sess-meta">
          {entry.status === "running" && <span className="sess-run" title="运行中" aria-label="运行中" />}
          {entry.badge && <span className="hui-badge" data-tone={entry.badge.tone} data-size="xs">{entry.badge.text}</span>}
          <span className="line">
            {[entry.archived ? "已归档" : entry.statusLabel, entry.timeLabel].filter(Boolean).join(" · ")}
          </span>
        </span>
        {entry.directoryLabel && (
          <span className="sess-meta"><span className="line pnav-ellipsis">{entry.directoryLabel}</span></span>
        )}
      </button>
      {canOpenMenu && (
        <button
          type="button"
          className="pnav-icon-button pnav-session-actions"
          aria-label={`会话操作：${entry.title}`}
          aria-haspopup="menu"
          onClick={(event) => {
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            onOpenMenu(rect.left, rect.bottom + 4);
          }}
        >
          <IconDots size={15} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}


/** 外部页面可隐藏侧栏，重开时延续目录折叠状态。 */
export function SessionDirectorySidebar<Entry extends SessionSidebarEntry>({
  groups, pinnedEntries = [], archivedEntries = [], selectedSessionId, landingSessionId, search,
  includeArchived = false, visible = true, sectionTitle = "会话", newSessionLabel = "新建会话",
  newSessionActive = selectedSessionId === null, searchLabel = "搜索会话", searchPlaceholder = "过滤会话或目录",
  emptyMessage = "还没有会话。", noResultsMessage = "没有匹配的会话。", headerSlot, footerSlot, actions,
}: SessionDirectorySidebarProps<Entry>): ReactElement {
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const [contextMenu, setContextMenu] = useState<{
    readonly x: number;
    readonly y: number;
    readonly items: readonly ContextMenuItem[];
  } | null>(null);
  const [renameTarget, setRenameTarget] = useState<{
    readonly conversationId: string;
    readonly initialTitle: string;
    readonly onSubmit: (title: string) => Promise<string | null>;
  } | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<{
    readonly title: string;
    readonly body: ReactNode;
    readonly confirmLabel: string;
    readonly danger?: boolean;
    readonly requireAckLabel?: string;
    readonly onSubmit: () => Promise<string | null>;
  } | null>(null);
  const [archivedExpanded, setArchivedExpanded] = useState(false);

  useEffect(() => {
    if (visible) return
    setContextMenu(null);
    setRenameTarget(null);
    setConfirmTarget(null);
  }, [visible]);

  useEffect(() => {
    if (!visible || !landingSessionId) return
    const group = groups.find(item => item.records.some(entry => entry.conversationId === landingSessionId))
    if (group) setCollapsedDirs(previous => previous[group.directoryKey] ? { ...previous, [group.directoryKey]: false } : previous)
    if (archivedEntries.some(entry => entry.conversationId === landingSessionId)) setArchivedExpanded(true)
  }, [visible, landingSessionId, groups, archivedEntries]);

  const { query: query, groups: visibleGroups, pinned: visiblePinned, archived: visibleArchived } =
    filterSessionSidebar(groups, pinnedEntries, archivedEntries, search, includeArchived)
  const groupedCount = groups.reduce((sum, group) => sum + group.records.length, 0)
  const archivedSectionOpen = Boolean(query) || archivedExpanded
  const hasSessions = Boolean(visibleGroups.length || visiblePinned.length || visibleArchived.length)

  const sessionMenuIcons: Record<SessionMenuActionId, ReactNode> = {
    rename: <IconPencil size={15} aria-hidden="true" />,
    pin: <IconPin size={15} aria-hidden="true" />,
    "copy-markdown": <IconCopy size={15} aria-hidden="true" />,
    "copy-directory": <IconCopy size={15} aria-hidden="true" />,
    "reveal-directory": <IconFolderOpen size={15} aria-hidden="true" />,
    archive: <IconArchive size={15} aria-hidden="true" />,
    restore: <IconRestore size={15} aria-hidden="true" />,
    delete: <IconTrash size={15} aria-hidden="true" />,
  };
  const groupMenuIcons: Record<DirectoryGroupMenuActionId, ReactNode> = {
    "new-in-directory": <IconPlus size={15} aria-hidden="true" />,
    "copy-directory": <IconCopy size={15} aria-hidden="true" />,
    "reveal-directory": <IconFolderOpen size={15} aria-hidden="true" />,
    "archive-group": <IconArchive size={15} aria-hidden="true" />,
    "delete-group": <IconTrash size={15} aria-hidden="true" />,
  };

  function openSessionMenu(entry: Entry, x: number, y: number) {
    const plan = planSessionMenu(entry, actions);
    if (plan.length === 0) return;
    const items: ContextMenuItem[] = plan.map((item) => "onSelect" in item ? item : ({
      ...item,
      icon: sessionMenuIcons[item.id],
      onSelect: () => {
        switch (item.id) {
          case "rename": {
            const rename = actions.renameSession;
            if (rename) {
              setRenameTarget({
                conversationId: entry.conversationId,
                initialTitle: entry.title,
                onSubmit: (nextTitle) => rename(entry.conversationId, nextTitle),
              });
            }
            break;
          }
          case "pin":
            void actions.pinSession?.(entry.conversationId, !entry.pinned);
            break;
          case "copy-markdown":
            void actions.copySessionMarkdown?.(entry.conversationId);
            break;
          case "copy-directory":
            void actions.copyDirectoryPath?.(entry.conversationId);
            break;
          case "reveal-directory":
            void actions.revealDirectory?.(entry.conversationId);
            break;
          case "archive":
            void actions.archiveSession?.(entry.conversationId);
            break;
          case "restore":
            void actions.restoreSession?.(entry.conversationId);
            break;
          case "delete":
            openDeleteSessionConfirm(entry);
            break;
        }
      },
    }));
    setContextMenu({ x, y, items });
  }

  function openGroupMenu(group: SessionDirectoryGroup<Entry>, x: number, y: number) {
    const plan = planDirectoryGroupMenu(group, actions);
    if (plan.length === 0) return;
    const firstConversationId = group.records[0]?.conversationId;
    const items: ContextMenuItem[] = plan.map((item) => ({
      ...item,
      icon: groupMenuIcons[item.id],
      onSelect: () => {
        switch (item.id) {
          case "new-in-directory":
            if (group.directoryPath) actions.newSessionInDirectory?.(group.directoryPath);
            break;
          case "copy-directory":
            if (firstConversationId) void actions.copyDirectoryPath?.(firstConversationId);
            break;
          case "reveal-directory":
            if (firstConversationId) void actions.revealDirectory?.(firstConversationId);
            break;
          case "archive-group":
            openArchiveGroupConfirm(group);
            break;
          case "delete-group":
            openDeleteGroupConfirm(group);
            break;
        }
      },
    }));
    setContextMenu({ x, y, items });
  }

  /** 单条删除确认（Spec 6.4）：无需勾选，主按钮红色「删除」。 */
  function openDeleteSessionConfirm(entry: SessionSidebarEntry) {
    setConfirmTarget({
      title: `删除会话“${entry.title}”？`,
      body: "将清除本机的对话记录、草稿与待发消息，不会删除磁盘上的工程目录。此操作无法撤销。",
      confirmLabel: "删除",
      danger: true,
      onSubmit: () => actions.deleteSession?.(entry.conversationId) ?? Promise.resolve(null),
    });
  }

  /** 整组删除确认（Spec 6.4）：必须勾选「我已了解，不会删除磁盘目录」才可提交。 */
  function openDeleteGroupConfirm(group: SessionDirectoryGroup<Entry>) {
    const ids = group.records.map((entry) => entry.conversationId);
    const skipped = group.records.filter(
      (entry) => Boolean(entry.deleteDisabledReason) || entry.status === "running" || entry.status === "waiting_approval",
    ).length;
    setConfirmTarget({
      title: `删除“${group.label}”下的 ${ids.length} 条会话？`,
      body: (
        <>
          <p>将清除本机的对话记录、草稿与待发消息，不会删除磁盘上的工程目录。此操作无法撤销。</p>
          {skipped > 0 && <p>另有 {skipped} 条会话将被跳过（不可删除或正在运行）。</p>}
        </>
      ),
      confirmLabel: "删除",
      danger: true,
      requireAckLabel: "我已了解，不会删除磁盘目录",
      onSubmit: () => actions.deleteGroup?.(ids) ?? Promise.resolve(null),
    });
  }

  /** 整组归档确认（Spec 6.4）：普通确认，运行中的会话由批量逻辑跳过。 */
  function openArchiveGroupConfirm(group: SessionDirectoryGroup<Entry>) {
    const ids = group.records.map((entry) => entry.conversationId);
    const runningCount = group.records.filter(
      (entry) => entry.status === "running" || entry.status === "waiting_approval",
    ).length;
    setConfirmTarget({
      title: `归档“${group.label}”下的会话？`,
      body: `将归档 ${ids.length} 条会话；运行中的 ${runningCount} 条会被跳过。归档后可在“已归档”中恢复。`,
      confirmLabel: "归档",
      onSubmit: () => actions.archiveGroup?.(ids) ?? Promise.resolve(null),
    });
  }

  const renderEntry = (entry: Entry) => (
    <SessionRow key={entry.conversationId} entry={entry} active={selectedSessionId === entry.conversationId}
      landing={visible && landingSessionId === entry.conversationId} select={actions.selectSession}
      canOpenMenu={planSessionMenu(entry, actions).length > 0}
      onOpenMenu={(x, y) => openSessionMenu(entry, x, y)} />
  )

  return (
    <div className="session-directory-sidebar workbench-navigation" hidden={!visible}>
      <div className="sb-actions-wrap">
        <div className="sb-actions">
          <button
            type="button"
            className="pnav-new"
            data-active={newSessionActive}
            onClick={() => actions.createSession?.()}
          >
            <IconPencil size={14} aria-hidden="true" />
            <span>{newSessionLabel}</span>
          </button>
          {headerSlot}
        </div>
        {actions.setSearch && (
          <div className="sb-filter-wrap">
            <label className="pnav-search">
              <IconSearch size={14} aria-hidden="true" />
              <input
                aria-label={searchLabel}
                placeholder={searchPlaceholder}
                value={search}
                onChange={(event) => actions.setSearch?.(event.target.value)}
              />
            </label>
            {archivedEntries.length > 0 && actions.setIncludeArchived && (
              <button
                type="button"
                className="pnav-icon-button pnav-archived-toggle"
                aria-label="含已归档"
                title="搜索时包含已归档会话"
                aria-pressed={includeArchived}
                onClick={() => actions.setIncludeArchived?.(!includeArchived)}
              >
                <IconArchive size={15} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
      </div>

      <div className="my-sessions" aria-label={sectionTitle}>
        <div className="sb-scroll">
          {visiblePinned.length > 0 && (
            <>
              <div className="sb-block-head">
                <span>置顶</span>
                <span className="sb-block-act count">{visiblePinned.length}</span>
              </div>
              {visiblePinned.map(renderEntry)}
            </>
          )}

          <div className="sb-block-head">
            <span>{sectionTitle}</span>
            {groupedCount > 0 && <span className="sb-block-act count">{groupedCount}</span>}
          </div>

          {!hasSessions ? (
            <p className="side-empty">{query ? noResultsMessage : emptyMessage}</p>
          ) : (
            visibleGroups.map((group) => {
              const open = Boolean(query) || collapsedDirs[group.directoryKey] !== true;
              const groupMenu = planDirectoryGroupMenu(group, actions);
              return (
                <div key={group.directoryKey} className="sb-grp">
                  <div className="grp-head-row">
                    <button
                      type="button"
                      className={`grp-head${open ? "" : " is-closed"}`}
                      aria-expanded={open}
                      title={group.directoryPath ?? group.label}
                      onClick={() => setCollapsedDirs((prev) => ({
                        ...prev,
                        [group.directoryKey]: open,
                      }))}
                    >
                      <span className="chev">
                        <IconChevronDown size={13} aria-hidden="true" />
                      </span>
                      <IconFolder size={15} aria-hidden="true" />
                      <span className="d pnav-ellipsis">{group.label}</span>
                      <span className="n">{group.records.length}</span>
                    </button>
                    {groupMenu.length > 0 && (
                      <button
                        type="button"
                        className="pnav-icon-button pnav-session-actions grp-more"
                        aria-label={`目录操作：${group.label}`}
                        aria-haspopup="menu"
                        onClick={(event) => {
                          event.stopPropagation();
                          const rect = event.currentTarget.getBoundingClientRect();
                          openGroupMenu(group, rect.left, rect.bottom + 4);
                        }}
                      >
                        <IconDots size={15} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                  <div className="grp-collapse" data-open={open ? "1" : "0"} inert={!open || undefined}>
                    <div className="grp-collapse-inner">
                      <div className="grp-body">
                        {group.records.map(renderEntry)}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })
          )}

          {visibleArchived.length > 0 && (
            <div className="sb-grp">
              <button
                type="button"
                className={`grp-head${archivedSectionOpen ? "" : " is-closed"}`}
                aria-expanded={archivedSectionOpen}
                title="已归档的会话"
                onClick={() => setArchivedExpanded((prev) => !prev)}
              >
                <span className="chev">
                  <IconChevronDown size={13} aria-hidden="true" />
                </span>
                <IconArchive size={15} aria-hidden="true" />
                <span className="d pnav-ellipsis">已归档</span>
                <span className="n">{visibleArchived.length}</span>
              </button>
              <div className="grp-collapse" data-open={archivedSectionOpen ? "1" : "0"} inert={!archivedSectionOpen || undefined}>
                <div className="grp-collapse-inner">
                  <div className="grp-body">
                    {visibleArchived.map(renderEntry)}
                  </div>
                </div>
              </div>
            </div>
          )}
          {footerSlot}
        </div>
      </div>

      {contextMenu && (
        <ContextMenu
          ariaLabel="会话操作"
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenu.items}
          onClose={() => setContextMenu(null)}
        />
      )}
      {renameTarget && (
        <RenameDialog dialogTitle="重命名会话" fieldLabel="会话名称" placeholder="输入新的会话名称"
          initialTitle={renameTarget.initialTitle}
          onClose={() => setRenameTarget(null)}
          onSubmit={renameTarget.onSubmit}
        />
      )}
      {confirmTarget && (
        <ConfirmDialog
          title={confirmTarget.title}
          body={confirmTarget.body}
          confirmLabel={confirmTarget.confirmLabel}
          danger={confirmTarget.danger}
          requireAckLabel={confirmTarget.requireAckLabel}
          onClose={() => setConfirmTarget(null)}
          onSubmit={confirmTarget.onSubmit}
        />
      )}
    </div>
  )
}
