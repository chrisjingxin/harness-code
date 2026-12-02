/**
 * 结构化工具显示块：只渲染调用方已经投影的文本、路径和差异行。
 * 路径图标共用 HC-207 实现；支持按路径或类型异步着色，不读取文件、解析私有载荷或解释审批。
 */
import { useMemo } from "react"
import type { ReactElement } from "react"
import { FileReference } from "../rendering/markdown.js"
import { renderSpans, sliceSpansPerLine } from "../rendering/render-spans.js"
import { looksLikeStructuredJson, resolveLanguageForPath } from "../rendering/syntax/language-catalog.js"
import type { LanguageId } from "../rendering/syntax/language-catalog.js"
import type { SyntaxSpan } from "../rendering/syntax/protocol.js"
import { useSyntaxHighlight } from "../rendering/syntax/use-syntax-highlight.js"
import type { RenderingActions } from "../rendering/types.js"
import type { ConversationToolBlock } from "./types.js"

type DisplayLine = { readonly number?: number; readonly text: string }

/** 结构化内容不完整时整体退回原文，避免显示一半结果误以为完整。 */
export function usableToolBlocks(blocks: readonly ConversationToolBlock[] | undefined): readonly ConversationToolBlock[] {
  if (!Array.isArray(blocks) || blocks.length === 0 || !blocks.every(isUsableBlock)) return []
  return blocks
}

function isLine(value: unknown): value is DisplayLine {
  if (!value || typeof value !== "object") return false
  const line = value as { number?: unknown; text?: unknown }
  return typeof line.text === "string" && (line.number === undefined || typeof line.number === "number")
}

function isUsableBlock(value: unknown): value is ConversationToolBlock {
  if (!value || typeof value !== "object") return false
  const block = value as Record<string, unknown>
  if (block.kind === "text" || block.kind === "json") return typeof block.text === "string"
  if (block.kind === "file") return typeof block.path === "string" && typeof block.rangeLabel === "string" && typeof block.truncated === "boolean" && Array.isArray(block.lines) && block.lines.every(isLine)
  if (block.kind === "paths") return Array.isArray(block.paths) && block.paths.every(path => typeof path === "string")
  if (block.kind === "matches") return Array.isArray(block.groups) && block.groups.every(group => group && typeof group === "object" && typeof group.path === "string" && Array.isArray(group.lines) && group.lines.every(isLine))
  if (block.kind === "diff") return (block.path === undefined || typeof block.path === "string") && Array.isArray(block.rows) && block.rows.every(row => row && typeof row === "object" && ["add", "remove", "context"].includes(row.kind) && typeof row.text === "string")
  if (block.kind === "terminal") return (block.command === undefined || typeof block.command === "string") && typeof block.truncated === "boolean" && Array.isArray(block.lines) && block.lines.every(line => typeof line === "string")
  return false
}

export function countToolBlockLines(blocks: readonly ConversationToolBlock[]): number {
  return blocks.reduce((total, block) => {
    switch (block.kind) {
      case "text": case "json": return total + block.text.split("\n").length
      case "file": return total + block.lines.length + 1 + Number(block.truncated)
      case "paths": return total + block.paths.length
      case "matches": return total + block.groups.reduce((sum, group) => sum + group.lines.length + 1, 0)
      case "diff": return total + block.rows.length + Number(Boolean(block.path))
      case "terminal": return total + block.lines.length + Number(Boolean(block.command)) + Number(block.truncated)
    }
    return total
  }, 0)
}

function PathLabel({ path, openFile }: { path: string; openFile?: RenderingActions["openFile"] }): ReactElement {
  return <div className="wb-conversation-block-path"><FileReference path={path} openFile={openFile}>{path}</FileReference></div>
}

export function HighlightedPreBlock({ text, language }: { text: string; language: LanguageId }): ReactElement {
  const highlight = useSyntaxHighlight({ code: text, language })
  return (
    <pre className="wb-conversation-detail-pre">
      <code className="wb-syntax">{highlight.status === "highlighted" ? renderSpans(text, highlight.spans) : text}</code>
    </pre>
  )
}

/** 识别结构化文本的语法高亮语言：先识别 JSON，其次按路径/摘要后缀或命令行工具名回退。 */
export function inferStructuredTextLanguage(
  text: string,
  hint?: { readonly pathOrSummary?: string; readonly tone?: "read" | "write" | "neutral"; readonly label?: string },
): LanguageId {
  const trimmed = text.trim()
  if (looksLikeStructuredJson(trimmed)) return "json"
  if (hint?.pathOrSummary) {
    const cleaned = hint.pathOrSummary.trim().replace(/:\d+(?:-\d+|:\d+)?$/, "").trim()
    if (cleaned && !/\s/.test(cleaned)) {
      const resolved = resolveLanguageForPath(cleaned)
      if (resolved !== "plaintext") return resolved
    }
  }
  const label = hint?.label?.toLowerCase() ?? ""
  if (
    trimmed.startsWith("$ ")
    || /\b(?:bash|sh|shell|zsh|terminal|command|exec|run_command)\b/.test(label)
    || hint?.label?.includes("命令")
    || hint?.label?.includes("终端")
  ) {
    return "bash"
  }
  return "plaintext"
}

function NumberedLines({ lines, language = "plaintext" }: { lines: readonly DisplayLine[]; language?: LanguageId }): ReactElement {
  const rawLines = useMemo(() => lines.map(line => line.text), [lines])
  const code = useMemo(() => rawLines.join("\n"), [rawLines])
  const highlight = useSyntaxHighlight({ code, language: language === "plaintext" ? null : language })
  const lineSpans = useMemo(
    () => (highlight.status === "highlighted" ? sliceSpansPerLine(rawLines, highlight.spans) : null),
    [highlight, rawLines],
  )
  return (
    <div className="wb-conversation-block-lines">
      {lines.map((line, index) => {
        const spans = lineSpans?.[index]
        return (
          <div className="wb-conversation-block-line" key={index}>
            <span className="wb-conversation-block-number" aria-hidden="true">{line.number ?? ""}</span>
            <span className="wb-syntax">{spans?.length ? renderSpans(line.text, spans) : (line.text || "\u00a0")}</span>
          </div>
        )
      })}
    </div>
  )
}

type DiffRow = Extract<ConversationToolBlock, { kind: "diff" }>["rows"][number]

function HighlightedDiffRows({ path, rows }: { path?: string; rows: readonly DiffRow[] }): ReactElement {
  const language = resolveLanguageForPath(path)
  const { beforeLines, afterLines, beforeIndexByRow, afterIndexByRow } = useMemo(() => {
    const before: string[] = []
    const after: string[] = []
    const beforeIdx: number[] = []
    const afterIdx: number[] = []
    rows.forEach((row, i) => {
      const isEllipsis = row.kind === "context" && row.text === "⋯"
      const text = isEllipsis ? "" : row.text
      if (row.kind === "remove" || row.kind === "context") {
        beforeIdx[i] = before.length
        before.push(text)
      } else {
        beforeIdx[i] = -1
      }
      if (row.kind === "add" || row.kind === "context") {
        afterIdx[i] = after.length
        after.push(text)
      } else {
        afterIdx[i] = -1
      }
    })
    return { beforeLines: before, afterLines: after, beforeIndexByRow: beforeIdx, afterIndexByRow: afterIdx }
  }, [rows])

  const beforeCode = useMemo(() => beforeLines.join("\n"), [beforeLines])
  const afterCode = useMemo(() => afterLines.join("\n"), [afterLines])
  const langArg = language === "plaintext" ? null : language
  const beforeHighlight = useSyntaxHighlight({ code: beforeCode, language: langArg })
  const afterHighlight = useSyntaxHighlight({ code: afterCode, language: langArg })

  const beforeSpans = useMemo<readonly (readonly SyntaxSpan[])[] | null>(
    () => (beforeHighlight.status === "highlighted" ? sliceSpansPerLine(beforeLines, beforeHighlight.spans) : null),
    [beforeHighlight, beforeLines],
  )
  const afterSpans = useMemo<readonly (readonly SyntaxSpan[])[] | null>(
    () => (afterHighlight.status === "highlighted" ? sliceSpansPerLine(afterLines, afterHighlight.spans) : null),
    [afterHighlight, afterLines],
  )

  let oldNum = 1
  let newNum = 1
  return (
    <div className="wb-conversation-diff">
      {rows.map((row, rowIndex) => {
        const isEllipsis = row.kind === "context" && row.text === "⋯"
        let lineNum: number | "" = ""
        if (!isEllipsis) {
          if (row.kind === "remove") {
            lineNum = oldNum
            oldNum += 1
          } else if (row.kind === "add") {
            lineNum = newNum
            newNum += 1
          } else {
            lineNum = newNum
            oldNum += 1
            newNum += 1
          }
        }
        const beforeIdx = beforeIndexByRow[rowIndex] ?? -1
        const afterIdx = afterIndexByRow[rowIndex] ?? -1
        const spans = isEllipsis
          ? undefined
          : row.kind === "remove"
            ? (beforeIdx >= 0 ? beforeSpans?.[beforeIdx] : undefined)
            : (afterIdx >= 0 ? afterSpans?.[afterIdx] : undefined)
        return (
          <div key={rowIndex} className={`wb-conversation-diff-${row.kind}`} data-ellipsis={isEllipsis || undefined}>
            <span className="wb-conversation-diff-num" aria-hidden="true">{lineNum}</span>
            <span className="wb-conversation-diff-sign" aria-hidden="true">{row.kind === "add" ? "+" : row.kind === "remove" ? "−" : " "}</span>
            <span className="wb-syntax">{spans?.length ? renderSpans(row.text, spans) : (row.text || "\u00a0")}</span>
          </div>
        )
      })}
    </div>
  )
}

export function ConversationToolBlocks({
  blocks,
  rendering,
  fallbackSummary,
  fallbackTone,
  fallbackLabel,
}: {
  blocks: readonly ConversationToolBlock[]
  rendering?: RenderingActions
  fallbackSummary?: string
  fallbackTone?: "read" | "write" | "neutral"
  fallbackLabel?: string
}): ReactElement {
  return <div className="wb-conversation-blocks">{blocks.map((block, index) => {
    if (block.kind === "text") {
      const lang = inferStructuredTextLanguage(block.text, {
        pathOrSummary: fallbackSummary,
        tone: fallbackTone,
        label: fallbackLabel,
      })
      return lang !== "plaintext"
        ? <HighlightedPreBlock key={index} text={block.text} language={lang} />
        : <pre className="wb-conversation-detail-pre" key={index}>{block.text}</pre>
    }
    if (block.kind === "json") return <HighlightedPreBlock key={index} text={block.text} language="json" />
    if (block.kind === "file") {
      return (
        <section className="wb-conversation-block" key={index}>
          <div className="wb-conversation-block-heading"><PathLabel path={block.path} openFile={rendering?.openFile} /><span>{block.rangeLabel}</span></div>
          <NumberedLines lines={block.lines} language={resolveLanguageForPath(block.path)} />
          {block.truncated ? <p className="wb-conversation-block-notice">内容已截断</p> : null}
        </section>
      )
    }
    if (block.kind === "paths") return <div className="wb-conversation-block" key={index}>{block.paths.map((path, pathIndex) => <PathLabel key={pathIndex} path={path} openFile={rendering?.openFile} />)}</div>
    if (block.kind === "matches") {
      return (
        <div className="wb-conversation-block" key={index}>
          {block.groups.map((group, groupIndex) => (
            <section key={groupIndex}>
              <PathLabel path={group.path} openFile={rendering?.openFile} />
              <NumberedLines lines={group.lines} language={resolveLanguageForPath(group.path)} />
            </section>
          ))}
        </div>
      )
    }
    if (block.kind === "diff") {
      return (
        <div className="wb-conversation-block" key={index}>
          {block.path ? <PathLabel path={block.path} openFile={rendering?.openFile} /> : null}
          <HighlightedDiffRows path={block.path} rows={block.rows} />
        </div>
      )
    }
    if (block.kind === "terminal") {
      return (
        <div className="wb-conversation-block wb-conversation-terminal" key={index}>
          {block.command ? <div className="wb-conversation-terminal-command">$ {block.command}</div> : null}
          <HighlightedPreBlock text={block.lines.join("\n")} language="bash" />
          {block.truncated ? <p className="wb-conversation-block-notice">输出已截断</p> : null}
        </div>
      )
    }
    return null
  })}</div>
}
