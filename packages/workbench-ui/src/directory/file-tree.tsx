/** 右侧文件树（对齐原型稿 .dock-bar / .dock-tree / .f-badge）：支持文件变更标记与直接中央分屏打开。 */
import { IconChevronDown, IconChevronRight, IconFileSymlink, IconFolder, IconRefresh } from "@tabler/icons-react"
import { useId, useMemo, useRef, useState } from "react"
import type { KeyboardEvent, ReactElement, RefObject } from "react"
import { FileTypeIcon } from "../common/index.js"
import type { DirectoryScope } from "../contracts/index.js"
import type { DirectoryActionAvailability, DirectoryActions, DirectoryTreeRow, DirectoryTreeView } from "./types.js"

type FileExplorerProps = {
  scope: DirectoryScope
  directoryName: string
  tree: DirectoryTreeView
  selectedPath: string | null
  refresh: DirectoryActionAvailability
  open: DirectoryActionAvailability
  actions: DirectoryActions
  treeRef: RefObject<HTMLDivElement | null>
  preferCentralFileOpen?: boolean
  statusByPath?: ReadonlyMap<string, string>
}

/** 文件树位于右侧栏；当 preferCentralFileOpen 开启时，点击文件直接在中央分屏预览。 */
export function DirectoryFileExplorer({
  scope,
  directoryName,
  tree,
  selectedPath,
  refresh,
  open,
  actions,
  treeRef,
  preferCentralFileOpen,
  statusByPath,
}: FileExplorerProps): ReactElement {
  return <section className="project-file-explorer" aria-label="文件列表">
    <div className="project-file-explorer-header">
      <span className="project-file-explorer-title" title={directoryName}>
        <span>{directoryName}</span>
      </span>
      <button type="button" className="wb-icon-button" aria-label="刷新文件树" title={refresh.enabled ? "刷新" : refresh.reason}
        disabled={!refresh.enabled} onClick={() => actions.refreshTree(scope)}><IconRefresh size={14} aria-hidden="true" /></button>
    </div>
    {tree.freshness === "cached" ? <p className="project-tree-notice">文件列表为缓存 / 非实时</p> : null}
    {tree.status === "ready" && tree.message ? <p className="project-tree-notice" role="status">{tree.message}</p> : null}
    {!open.enabled ? <p className="project-tree-notice">{open.reason}</p> : null}
    <DirectoryFileTree
      scope={scope}
      tree={tree}
      selectedPath={selectedPath}
      open={open}
      actions={actions}
      treeRef={treeRef}
      preferCentralFileOpen={preferCentralFileOpen}
      statusByPath={statusByPath}
    />
  </section>
}

type FileTreeProps = {
  scope: DirectoryScope
  tree: DirectoryTreeView
  selectedPath: string | null
  open: DirectoryActionAvailability
  actions: DirectoryActions
  treeRef: RefObject<HTMLDivElement | null>
  preferCentralFileOpen?: boolean
  statusByPath?: ReadonlyMap<string, string>
}

/** 键盘焦点按路径保存，目录展开或刷新不会把焦点误移到另一行。 */
function DirectoryFileTree({
  scope,
  tree,
  selectedPath,
  open,
  actions,
  treeRef,
  preferCentralFileOpen,
  statusByPath,
}: FileTreeProps): ReactElement {
  const id = useId()
  const [focusedPath, setFocusedPath] = useState<string | null>(null)
  const visible = useMemo(() => visibleRows(tree.rows), [tree.rows])
  const focusedIndex = focusedPath === null ? 0 : Math.max(0, visible.findIndex(row => row.path === focusedPath))
  const focused = visible[focusedIndex]
  const rowElements = useRef(new Map<string, HTMLDivElement>())

  const focusRow = (index: number): void => {
    const row = visible[Math.max(0, Math.min(visible.length - 1, index))]
    if (!row) return
    setFocusedPath(row.path)
    rowElements.current.get(row.path)?.scrollIntoView?.({ block: "nearest" })
  }
  const activate = (row: DirectoryTreeRow): void => {
    if (row.kind === "directory") {
      if (row.hasChildren) actions.toggleDirectory(scope, row.path)
    } else if (open.enabled) {
      if (preferCentralFileOpen) actions.openCentralFile(scope, row.path)
      else actions.openFile(scope, row.path)
    }
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!focused) return
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      focusRow(focusedIndex + (event.key === "ArrowDown" ? 1 : -1))
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault()
      focusRow(event.key === "Home" ? 0 : visible.length - 1)
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      activate(focused)
    } else if (event.key === "ArrowRight" && focused.kind === "directory") {
      event.preventDefault()
      if (!focused.expanded && focused.hasChildren) actions.toggleDirectory(scope, focused.path)
      else if (focused.expanded && visible[focusedIndex + 1]?.depth === focused.depth + 1) focusRow(focusedIndex + 1)
    } else if (event.key === "ArrowLeft") {
      event.preventDefault()
      if (focused.kind === "directory" && focused.expanded) actions.toggleDirectory(scope, focused.path)
      else {
        const parent = focused.path.includes("/") ? focused.path.slice(0, focused.path.lastIndexOf("/")) : ""
        const parentIndex = visible.findIndex(row => row.path === parent)
        if (parentIndex >= 0) focusRow(parentIndex)
      }
    }
  }
  return <div ref={treeRef} className="project-file-tree" role="tree" aria-label="文件列表" tabIndex={0}
    aria-activedescendant={focused ? `${id}-row-${focusedIndex}` : undefined} onKeyDown={onKeyDown}>
    {tree.status === "loading" && visible.length === 0 ? <p className="project-tree-status">加载中…</p> : null}
    {tree.status === "error" ? <p className="project-tree-status project-tree-error" role="alert">{tree.message ?? "文件树加载失败"}</p> : null}
    {tree.status === "ready" && visible.length === 0 ? <p className="project-tree-status">空目录</p> : null}
    {visible.map((row, index) => {
      const disabled = row.kind === "directory" ? !row.hasChildren : !open.enabled
      const st = row.kind === "file" ? statusByPath?.get(row.path) : undefined
      const badgeCls = st === "A" ? "a" : st === "U" || st === "??" ? "u" : "m"
      const badgeTxt = st === "??" ? "U" : st
      return <div key={row.path} ref={element => {
        if (element) rowElements.current.set(row.path, element)
        else rowElements.current.delete(row.path)
      }} id={`${id}-row-${index}`} role="treeitem" aria-level={row.depth + 1}
        aria-expanded={row.kind === "directory" ? row.expanded : undefined}
        aria-selected={row.path === selectedPath} aria-disabled={disabled || undefined}
        className={`project-file-row${row.path === selectedPath ? " is-selected" : ""}${index === focusedIndex ? " is-focused" : ""}`}
        style={{ paddingInlineStart: 6 + row.depth * 12 }}
        onClick={() => { treeRef.current?.focus(); setFocusedPath(row.path); activate(row) }}>
        <span className="project-file-row-arrow" aria-hidden="true">
          {row.kind === "directory" ? row.expanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} /> : null}
        </span>
        {row.kind === "directory" ? <IconFolder size={14} aria-hidden="true" className="project-file-row-icon" />
          : row.kind === "symlink" ? <IconFileSymlink size={14} aria-hidden="true" className="project-file-row-icon" />
            : <FileTypeIcon name={row.name} />}
        <span className="project-file-row-name" title={row.path}>{row.name}</span>
        {badgeTxt ? <span className={`f-badge ${badgeCls}`}>{badgeTxt}</span> : null}
        {row.loading ? <span className="project-file-row-loading">…</span> : null}
      </div>
    })}
    {tree.limited ? <p className="project-tree-limited">工作区文件较多，仅展示部分内容</p> : null}
  </div>
}

function visibleRows(rows: readonly DirectoryTreeRow[]): readonly DirectoryTreeRow[] {
  const collapsed = new Set<string>()
  const visible: DirectoryTreeRow[] = []
  for (const row of rows) {
    const segments = row.path.split("/")
    if (segments.some((_, index) => index > 0 && collapsed.has(segments.slice(0, index).join("/")))) continue
    visible.push(row)
    if (row.kind === "directory" && !row.expanded) collapsed.add(row.path)
  }
  return visible
}
