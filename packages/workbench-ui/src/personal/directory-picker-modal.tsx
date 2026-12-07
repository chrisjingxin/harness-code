/**
 * 【功能定义】Web 端受限本机目录/文件选择弹窗，消费 `LocalFsBrowserHost`。
 * 【协作边界】代替浏览器缺失的原生 `dialog.showOpenDialog`，仅提交用户明确确认的路径。
 */
import { useCallback, useEffect, useState } from "react"
import { IconArrowUp, IconCheck, IconFile, IconFolder, IconX } from "@tabler/icons-react"
import type { FsBrowseEntry, FsBrowseResult, LocalFsBrowserHost } from "@workbench/local-core/contracts"

export type DirectoryPickerMode = "directory" | "files" | "directories"

export interface DirectoryPickerModalProps {
  readonly open: boolean
  readonly mode: DirectoryPickerMode
  readonly fsBrowser: LocalFsBrowserHost
  readonly initialPath?: string | null
  readonly onConfirm: (selectedPaths: readonly string[]) => void
  readonly onCancel: () => void
}

export function DirectoryPickerModal({
  open,
  mode,
  fsBrowser,
  initialPath,
  onConfirm,
  onCancel,
}: DirectoryPickerModalProps) {
  const [listing, setListing] = useState<FsBrowseResult | null>(null)
  const [pathInput, setPathInput] = useState("")
  const [selected, setSelected] = useState<readonly string[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")

  const browseMode = mode === "files" ? "all" : "directories"

  const loadPath = useCallback(async (target?: string) => {
    setLoading(true)
    setError("")
    try {
      const res = await fsBrowser.list(target, browseMode)
      if (res.ok) {
        setListing(res.value)
        setPathInput(res.value.currentPath)
      } else {
        setError(res.error.message)
      }
    } catch {
      setError("无法浏览本机目录，请检查本地服务连接。")
    } finally {
      setLoading(false)
    }
  }, [fsBrowser, browseMode])

  useEffect(() => {
    if (!open) return
    setSelected([])
    void loadPath(initialPath || undefined)
  }, [open, initialPath, loadPath])

  if (!open) return null

  const toggleItem = (entry: FsBrowseEntry) => {
    if (mode === "directory") {
      void loadPath(entry.path)
      return
    }
    if (mode === "files" && entry.kind === "directory") {
      void loadPath(entry.path)
      return
    }
    setSelected(prev => (prev.includes(entry.path) ? prev.filter(p => p !== entry.path) : [...prev, entry.path]))
  }

  const title = mode === "directory"
    ? "选择本机工作目录"
    : mode === "files"
      ? "选择本机文件附件"
      : "选择本机参考目录"

  const canConfirm = mode === "directory" ? Boolean(listing?.currentPath) : selected.length > 0

  return (
    <div className="wb-picker-backdrop" role="presentation" onClick={event => { if (event.target === event.currentTarget) onCancel() }}>
      <div className="wb-picker-dialog" role="dialog" aria-modal="true" aria-label={title}>
        <div className="wb-picker-head">
          <h3>{title}</h3>
          <button type="button" className="wb-icon-btn" aria-label="关闭" onClick={onCancel}>
            <IconX size={16} />
          </button>
        </div>

        <div className="wb-picker-nav">
          <button
            type="button"
            className="wb-button wb-button-secondary"
            disabled={!listing?.parentPath || loading}
            onClick={() => { if (listing?.parentPath) void loadPath(listing.parentPath) }}
          >
            <IconArrowUp size={14} /> 上级
          </button>
          <input
            aria-label="当前路径"
            className="wb-picker-path-input"
            value={pathInput}
            onChange={event => setPathInput(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && pathInput.trim()) void loadPath(pathInput.trim())
            }}
          />
          <button
            type="button"
            className="wb-button wb-button-secondary"
            disabled={!pathInput.trim() || loading}
            onClick={() => void loadPath(pathInput.trim())}
          >
            前往
          </button>
        </div>

        {listing && listing.roots.length > 0 && (
          <div className="wb-picker-roots">
            {listing.roots.map(root => (
              <button
                key={root}
                type="button"
                className={`wb-picker-root-chip${listing.currentPath === root ? " is-active" : ""}`}
                onClick={() => void loadPath(root)}
              >
                {root}
              </button>
            ))}
          </div>
        )}

        {error && <p className="wb-picker-error" role="alert">{error}</p>}

        <div className="wb-picker-list" role="listbox" aria-multiselectable={mode !== "directory"}>
          {loading && <div className="wb-picker-empty">正在读取目录…</div>}
          {!loading && listing && listing.entries.length === 0 && (
            <div className="wb-picker-empty">{mode === "directory" ? "当前目录下没有子文件夹" : "当前目录为空"}</div>
          )}
          {!loading && listing?.entries.map(entry => {
            const isSelected = selected.includes(entry.path)
            return (
              <div
                key={entry.path}
                className={`wb-picker-row${isSelected ? " is-selected" : ""}`}
                role="option"
                aria-selected={isSelected}
                onClick={() => toggleItem(entry)}
                onDoubleClick={() => {
                  if (entry.kind === "directory") void loadPath(entry.path)
                }}
              >
                {entry.kind === "directory" ? <IconFolder size={16} /> : <IconFile size={16} />}
                <span className="wb-picker-row-name">{entry.name}</span>
                {mode === "directories" && entry.kind === "directory" && (
                  <button
                    type="button"
                    className="wb-button wb-button-ghost wb-picker-enter-btn"
                    onClick={event => {
                      event.stopPropagation()
                      void loadPath(entry.path)
                    }}
                  >
                    进入
                  </button>
                )}
                {isSelected && <IconCheck size={15} className="wb-picker-check" />}
              </div>
            )
          })}
        </div>

        <div className="wb-picker-foot">
          <span className="wb-picker-foot-hint">
            {mode === "directory"
              ? `将使用：${listing?.currentPath ?? "—"}`
              : `已选择 ${selected.length} 项`}
          </span>
          <div className="wb-picker-foot-actions">
            <button type="button" className="wb-button wb-button-secondary" onClick={onCancel}>
              取消
            </button>
            <button
              type="button"
              className="wb-button wb-button-primary"
              disabled={!canConfirm}
              onClick={() => {
                if (mode === "directory" && listing?.currentPath) {
                  onConfirm([listing.currentPath])
                } else if (selected.length > 0) {
                  onConfirm(selected)
                }
              }}
            >
              确认选择
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
