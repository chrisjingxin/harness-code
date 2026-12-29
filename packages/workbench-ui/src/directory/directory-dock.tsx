/**
 * 右侧文件/变更 Dock（1:1 还原原型稿 .rail）：
 * 支持“文件”与“变更”双 Tab、可拖拽调宽、点击文件直接在中央分屏或右侧预览打开。
 */
import { IconClock, IconFolder, IconGitBranch, IconLockFilled, IconX } from "@tabler/icons-react"
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { KeyboardEvent, PointerEvent as ReactPointerEvent, ReactElement, RefObject } from "react"
import { FileTypeIcon } from "../common/index.js"
import { DirectoryFileExplorer } from "./file-tree.js"
import { FileReader } from "./file-view.js"
import { DirectoryGitPanel } from "./git-panel.js"
import type { DirectoryScope } from "../contracts/index.js"
import type { DirectoryDockProps } from "./types.js"

/** 独立右侧区域；关闭时保持挂载，调用方控制实际开关及宽度。 */
export function DirectoryDock(props: DirectoryDockProps): ReactElement {
  const { scope, directoryName, availability, tree, files, changes, gates, viewState, actions, preferCentralFileOpen, sessionMeta } = props
  const uid = useId()
  const treeRef = useRef<HTMLDivElement>(null)
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<{ x: number; width: number } | null>(null)
  const showGit = props.showGit !== false
  const panel = showGit ? viewState.panel : "files"
  const denied = availability.state === "denied"
  const showChanges = showGit && !denied && (availability.state !== "offline" || changes.freshness === "cached")
  const identity = projectScopeKey(scope)

  const statusByPath = useMemo(() => {
    const map = new Map<string, string>()
    if (!showGit) return map
    for (const f of changes.repository?.files ?? []) {
      map.set(f.path, f.status)
    }
    return map
  }, [changes.repository?.files, showGit])

  useEffect(() => {
    if (!dragging) return
    const move = (event: PointerEvent) => {
      const drag = dragRef.current
      if (drag) actions.setDockWidth(scope, Math.max(260, Math.min(480, drag.width - (event.clientX - drag.x))))
    }
    const up = () => { dragRef.current = null; setDragging(false) }
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", up)
    window.addEventListener("pointercancel", up)
    window.addEventListener("blur", up)
    return () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", up)
      window.removeEventListener("pointercancel", up)
      window.removeEventListener("blur", up)
    }
  }, [actions, dragging, scope])

  const resizeStart = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    dragRef.current = { x: event.clientX, width: viewState.dockWidthPx }
    setDragging(true)
  }
  const onPanelKeys = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!(event.target instanceof HTMLButtonElement) || event.target.getAttribute("role") !== "tab") return
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
    event.preventDefault()
    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    const current = tabs.indexOf(event.target)
    const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
      : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length
    const target = tabs[next]
    target?.focus()
    if (target?.dataset.panel === "files" || target?.dataset.panel === "changes") actions.selectPanel(scope, target.dataset.panel)
  }

  const showInlinePreview = !preferCentralFileOpen || viewState.fileTabs.length > 0

  return <aside className="project-context-dock" style={{ width: viewState.dockOpen ? viewState.dockWidthPx : 0 }}
    data-active-panel={panel} aria-label="项目文件与变更" aria-hidden={viewState.dockOpen ? undefined : true} inert={!viewState.dockOpen}>
    <div className={`project-dock-resize${dragging ? " is-dragging" : ""}`} role="separator" aria-orientation="vertical"
      aria-label="调整右侧面板宽度" onPointerDown={resizeStart} />
    <header className="project-dock-header">
      <div className="project-dock-tabs" role="tablist" aria-label="项目面板" onKeyDown={onPanelKeys}>
        <button type="button" role="tab" id={`${uid}-files-tab`} aria-controls={`${uid}-files-panel`} aria-selected={panel === "files"}
          tabIndex={panel === "files" ? 0 : -1} data-panel="files" className={panel === "files" ? "project-dock-tab is-selected" : "project-dock-tab"}
          onClick={() => actions.selectPanel(scope, "files")}><IconFolder size={14} aria-hidden="true" />文件</button>
        {showGit ? (
          <button type="button" role="tab" id={`${uid}-changes-tab`} aria-controls={`${uid}-changes-panel`} aria-selected={panel === "changes"}
            tabIndex={panel === "changes" ? 0 : -1} data-panel="changes" className={panel === "changes" ? "project-dock-tab is-selected" : "project-dock-tab"}
            onClick={() => actions.selectPanel(scope, "changes")}><IconGitBranch size={14} aria-hidden="true" />变更
            {showChanges && changes.repository ? (
              <span
                className="project-git-count"
                data-has-changes={changes.repository.files.length > 0 ? "true" : undefined}
              >
                {changes.repository.files.length}
              </span>
            ) : null}
          </button>
        ) : null}
      </div>
      <button type="button" className="wb-icon-button project-dock-close" aria-label="关闭右侧面板" title="关闭右栏"
        onClick={() => actions.setDockOpen(scope, false)}><IconX size={15} aria-hidden="true" /></button>
    </header>
    {availability.state !== "available" ? <p className="project-availability" role="status">{availability.message}</p> : null}

    <div id={`${uid}-files-panel`} role="tabpanel" aria-labelledby={`${uid}-files-tab`}
      className={`project-dock-body${!showInlinePreview ? " is-tree-only" : " project-dock-code-body"}`} hidden={panel !== "files"} inert={panel !== "files"}>
      {denied ? <p className="project-panel-empty">当前无权查看目录文件。</p> : !showInlinePreview ? (
        <div className="project-dock-files-scroll" key={identity}>
          <DirectoryFileExplorer
            scope={scope}
            directoryName={directoryName}
            tree={tree}
            selectedPath={viewState.selectedPath}
            refresh={gates.refreshTree}
            open={gates.openFile}
            actions={actions}
            treeRef={treeRef}
            preferCentralFileOpen
            statusByPath={statusByPath}
          />
          {sessionMeta && (
            <div className="project-rail-block">
              <span className="project-rail-title">会话</span>
              <div className="project-dir-line"><IconClock size={12} aria-hidden="true" /><span>最近更新 {sessionMeta.updatedLabel}</span></div>
              <div className="project-dir-line"><IconLockFilled size={12} aria-hidden="true" /><span>{sessionMeta.modeLabel}</span></div>
            </div>
          )}
        </div>
      ) : (
        <div className={`project-code-layout${viewState.fileTabs.length ? " has-file-preview" : ""}`} key={identity}>
          <DirectoryFileExplorer scope={scope} directoryName={directoryName} tree={tree} selectedPath={viewState.selectedPath}
            refresh={gates.refreshTree} open={gates.openFile} actions={actions} treeRef={treeRef}
            preferCentralFileOpen={preferCentralFileOpen} statusByPath={statusByPath} />
          <DirectoryDockFiles {...props} treeRef={treeRef} uid={uid} />
        </div>
      )}
      {!denied && !preferCentralFileOpen && viewState.fileTabs.length === 0 ? <p className="project-file-empty">从上方文件树打开文件查看预览</p> : null}
    </div>

    {showGit ? (
      <div id={`${uid}-changes-panel`} role="tabpanel" aria-labelledby={`${uid}-changes-tab`}
        className="project-dock-body" hidden={panel !== "changes"} inert={panel !== "changes"}>
        {denied ? <p className="project-panel-empty">当前无权查看目录变更。</p>
          : showChanges ? <DirectoryGitPanel key={identity} {...props} />
            : <p className="project-panel-empty">当前没有可展示的离线变更缓存。</p>}
      </div>
    ) : null}
  </aside>
}

type DockFilesProps = DirectoryDockProps & { treeRef: RefObject<HTMLDivElement | null>; uid: string }

/** 所有右侧页签的阅读器保持挂载，切换时保留各自滚动。 */
function DirectoryDockFiles({ scope, files, gates, viewState, actions, treeRef, uid }: DockFilesProps): ReactElement {
  const tabs = viewState.fileTabs
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>())
  const closingPath = useRef<string | null>(null)
  useLayoutEffect(() => {
    const closed = closingPath.current
    if (closed === null || tabs.some(tab => tab.path === closed)) return
    closingPath.current = null
    const active = viewState.activeFilePath ? buttonRefs.current.get(viewState.activeFilePath) : undefined
    if (active) active.focus()
    else treeRef.current?.focus()
  }, [viewState.activeFilePath, tabs, treeRef])
  const close = (path: string): void => { closingPath.current = path; actions.closeFileTab(scope, path) }
  const onKeys = (event: KeyboardEvent<HTMLDivElement>): void => {
    const focused = event.target
    if (!(focused instanceof HTMLButtonElement) || focused.getAttribute("role") !== "tab") return
    const current = tabs.findIndex(tab => tab.path === focused.dataset.path)
    if (current < 0) return
    if (event.key === "Delete") { event.preventDefault(); close(tabs[current]!.path); return }
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
    event.preventDefault()
    const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
      : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length
    const target = tabs[next]
    if (target) { actions.selectFileTab(scope, target.path); buttonRefs.current.get(target.path)?.focus() }
  }
  if (tabs.length === 0) return <></>
  return <div className="project-code-panel">
    <div className="project-file-tabs" role="tablist" aria-label="右侧已打开文件" onKeyDown={onKeys}>
      {tabs.map(tab => {
        const selected = tab.path === viewState.activeFilePath
        const id = `${uid}-file-${encodeURIComponent(tab.path)}`
        return <div key={tab.path} className={`project-file-tab${selected ? " is-active" : ""}`}>
          <button ref={element => { if (element) buttonRefs.current.set(tab.path, element); else buttonRefs.current.delete(tab.path) }}
            type="button" role="tab" id={`${id}-tab`} aria-controls={`${id}-panel`} aria-selected={selected}
            tabIndex={selected ? 0 : -1} className="project-file-tab-select" data-path={tab.path} title={tab.path}
            onClick={() => actions.selectFileTab(scope, tab.path)}><FileTypeIcon name={tab.name} /><span className="project-file-tab-name">{tab.name}</span></button>
          <button type="button" className="project-file-tab-close" aria-label={`关闭右侧文件 ${tab.path}`} title="关闭"
            onClick={() => close(tab.path)}><IconX size={12} aria-hidden="true" /></button>
        </div>
      })}
    </div>
    {tabs.map(tab => {
      const active = tab.path === viewState.activeFilePath
      const id = `${uid}-file-${encodeURIComponent(tab.path)}`
      return <div key={tab.path} id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-tab`}
        className="project-dock-file-panel" hidden={!active} inert={!active}>
        <FileReader scope={scope} path={tab.path} view={files[tab.path]} refresh={gates.refreshFile}
          onRefresh={actions.refreshFile} openCentral={gates.openCentral} onOpenCentral={actions.openCentralFile} />
      </div>
    })}
  </div>
}

function projectScopeKey(scope: DirectoryScope): string {
  return JSON.stringify([scope.namespace, scope.ownerId, scope.contextId, scope.directoryId])
}
