/**
 * 【功能定义】长文本与大 JSON 载荷折叠展示原语：默认按字符数与行数截断，支持用户一键展开/收起。
 */
import { useMemo, useState } from "react"
import type { ReactElement } from "react"

export interface FoldTextProps {
  readonly value: unknown
  readonly maxChars?: number
  readonly maxLines?: number
  readonly emptyText?: string
}

function formatTextValue(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

export function FoldText({
  value,
  maxChars = 640,
  maxLines = 14,
  emptyText = "无内容",
}: FoldTextProps): ReactElement {
  const [expanded, setExpanded] = useState(false)
  const fullText = useMemo(() => formatTextValue(value), [value])

  const preview = useMemo(() => {
    if (!fullText) return { text: "", folded: false }
    const lines = fullText.split("\n")
    let clipped = fullText
    let folded = false
    if (lines.length > maxLines) {
      clipped = lines.slice(0, maxLines).join("\n")
      folded = true
    }
    if (clipped.length > maxChars) {
      clipped = clipped.slice(0, maxChars)
      folded = true
    }
    return { text: folded ? `${clipped}…` : clipped, folded }
  }, [fullText, maxChars, maxLines])

  if (!fullText) {
    return <span className="wb-trace-empty-inline">{emptyText}</span>
  }

  return (
    <div className="wb-trace-fold">
      <pre className="wb-trace-code">{expanded || !preview.folded ? fullText : preview.text}</pre>
      {preview.folded ? (
        <button
          type="button"
          className="wb-trace-fold-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded(prev => !prev)}
        >
          {expanded ? "收起长文本" : `展开全部（${fullText.length.toLocaleString("en-US")} 字符）`}
        </button>
      ) : null}
    </div>
  )
}
