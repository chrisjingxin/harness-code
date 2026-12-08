/** 将 Worker 的 UTF-8 字节范围映射回 React 文本；任何非法范围都保留原文。 */
import type { ReactNode } from "react"
import type { SyntaxSpan } from "./syntax/protocol.js"

const scopes = new Set(["comment", "keyword", "function", "variable", "string", "number", "type", "operator", "punctuation", "tag", "attribute", "constant", "plain"])

/** 零分配计算字符串按 UTF-8 编码后的精确字节数（与 `TextEncoder` 对孤立代理替换 U+FFFD 的行为一致）。 */
function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

function isSpansSorted(spans: readonly SyntaxSpan[]): boolean {
  for (let i = 1; i < spans.length; i += 1) {
    const prev = spans[i - 1]!
    const curr = spans[i]!
    if (curr.startByte < prev.startByte || (curr.startByte === prev.startByte && curr.endByte < prev.endByte)) {
      return false
    }
  }
  return true
}

/** 按换行切分整段代码的 UTF-8 语法高亮范围，供逐行渲染与差异行复用。 */
export function sliceSpansPerLine(lines: readonly string[], spans: readonly SyntaxSpan[]): readonly (readonly SyntaxSpan[])[] {
  if (lines.length === 0) return []
  const perLine: SyntaxSpan[][] = lines.map(() => [])
  let lineStart = 0
  let spanIdx = 0
  const sorted = isSpansSorted(spans)
    ? spans
    : [...spans].sort((a, b) => a.startByte - b.startByte || a.endByte - b.endByte)
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i] ?? ""
    const lineSpans = perLine[i]
    const lineBytes = utf8ByteLength(lineText)
    const lineEnd = lineStart + lineBytes
    while (spanIdx < sorted.length) {
      const candidate = sorted[spanIdx]
      if (!candidate || candidate.endByte > lineStart) break
      spanIdx += 1
    }
    for (let k = spanIdx; k < sorted.length; k += 1) {
      const span = sorted[k]
      if (!span || span.startByte >= lineEnd) break
      const startByte = Math.max(span.startByte, lineStart) - lineStart
      const endByte = Math.min(span.endByte, lineEnd) - lineStart
      if (startByte < endByte && lineSpans) {
        lineSpans.push({ startByte, endByte, scope: span.scope })
      }
    }
    lineStart = lineEnd + 1
  }
  return perLine
}

/** 范围为 UTF-8 字节半开区间；不接受越界、重叠或落在多字节字符中间的结果。 */
export function renderSpans(code: string, spans: readonly SyntaxSpan[]): ReactNode {
  if (spans.length === 0) return code
  const ordered = isSpansSorted(spans)
    ? spans
    : [...spans].sort((a, b) => a.startByte - b.startByte || a.endByte - b.endByte)
  const byteLength = utf8ByteLength(code)

  // 纯 ASCII 快速路径：字符索引与 UTF-8 字节索引完全一致，跳过 Int32Array 分配与逐字符编码。
  if (byteLength === code.length) {
    let previousEnd = 0
    for (const span of ordered) {
      if (!Number.isInteger(span.startByte) || !Number.isInteger(span.endByte) || span.startByte < previousEnd
        || span.startByte < 0 || span.endByte > byteLength || span.startByte >= span.endByte
        || !scopes.has(span.scope)) return code
      previousEnd = span.endByte
    }
    const parts: ReactNode[] = []
    let lastChar = 0
    for (const [index, span] of ordered.entries()) {
      const start = span.startByte
      const end = span.endByte
      if (start > lastChar) parts.push(code.slice(lastChar, start))
      parts.push(<span key={`${index}-${start}`} className={`syntax-${span.scope}`}>{code.slice(start, end)}</span>)
      lastChar = end
    }
    if (lastChar < code.length) parts.push(code.slice(lastChar))
    return parts
  }

  const byteToChar = new Int32Array(byteLength + 1).fill(-1)
  let byte = 0
  for (let i = 0; i < code.length;) {
    byteToChar[byte] = i
    const unit = code.charCodeAt(i)
    if (unit < 0x80) {
      byte += 1
      i += 1
    } else if (unit < 0x800) {
      byte += 2
      i += 1
    } else if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < code.length) {
      const next = code.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        byte += 4
        i += 2
      } else {
        byte += 3
        i += 1
      }
    } else {
      byte += 3
      i += 1
    }
  }
  byteToChar[byteLength] = code.length

  let previousEnd = 0
  for (const span of ordered) {
    if (!Number.isInteger(span.startByte) || !Number.isInteger(span.endByte) || span.startByte < previousEnd ||
      span.startByte < 0 || span.endByte > byteLength || span.startByte >= span.endByte ||
      byteToChar[span.startByte]! < 0 || byteToChar[span.endByte]! < 0 || !scopes.has(span.scope)) return code
    previousEnd = span.endByte
  }
  const parts: ReactNode[] = []
  let lastChar = 0
  for (const [index, span] of ordered.entries()) {
    const start = byteToChar[span.startByte]!, end = byteToChar[span.endByte]!
    if (start > lastChar) parts.push(code.slice(lastChar, start))
    parts.push(<span key={`${index}-${start}`} className={`syntax-${span.scope}`}>{code.slice(start, end)}</span>)
    lastChar = end
  }
  if (lastChar < code.length) parts.push(code.slice(lastChar))
  return parts
}
