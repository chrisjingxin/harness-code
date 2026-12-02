/**
 * 搜索文本的规范化、原文定位和短摘录。上游为索引/来源抽取，下游不含 DOM 或网络。
 * 按可见字素建立规范化到原文的偏移映射，避免全角/组合字符转换后高亮截错文字。
 */
const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" })
export const normalizeSearchText = (text: string): string => text.normalize("NFKC").toLowerCase()
export interface TextRange { readonly start: number; readonly end: number }
export interface SearchExcerpt { readonly snippet: string; readonly matchRanges: readonly TextRange[] }

/** 仅把用户输入解释为字面词；空输入是最近条目入口，不执行全文查询。 */
export function searchTerms(query: string): readonly string[] {
  const text = normalizeSearchText(query.trim())
  if (!text) return []
  if ([...text].length > 128) throw new Error("关键词最多 128 个字符。")
  const terms = [...new Set(text.split(/\s+/u))]
  if (terms.length > 8) throw new Error("关键词最多包含 8 个词。")
  return terms
}

/** 返回每个命中词在原文中的首个位置；跨字素映射仍使用原文 UTF-16 坐标。 */
export function textMatchRanges(text: string, terms: readonly string[]): readonly TextRange[] {
  let normalized = ""
  const starts: number[] = [], ends: number[] = []
  for (const part of segmenter.segment(text)) {
    const value = normalizeSearchText(part.segment)
    normalized += value
    for (let i = 0; i < value.length; i++) { starts.push(part.index); ends.push(part.index + part.segment.length) }
  }
  const ranges = terms.flatMap(term => {
    const position = normalized.indexOf(term)
    return position < 0 ? [] : [{ start: starts[position]!, end: ends[position + term.length - 1]! }]
  }).sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: { start: number; end: number }[] = []
  for (const range of ranges) {
    const last = merged.at(-1)
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end)
    else merged.push({ ...range })
  }
  return merged
}

/** 摘录最多 160 个 Unicode 字符，范围相对摘录；没有正文命中时保留开头作为上下文。 */
export function searchExcerpt(text: string, terms: readonly string[], limit = 160): SearchExcerpt {
  const ranges = textMatchRanges(text, terms)
  const offsets = [0]
  for (const char of text) offsets.push(offsets.at(-1)! + char.length)
  const first = ranges[0]?.start ?? 0
  let index = offsets.findIndex(offset => offset >= first)
  if (index < 0) index = 0
  const begin = Math.max(0, index - Math.floor(limit / 4))
  const start = offsets[begin]!, end = offsets[Math.min(offsets.length - 1, begin + limit)]!
  return { snippet: text.slice(start, end), matchRanges: ranges.flatMap(range =>
    range.start < end && range.end > start ? [{ start: Math.max(start, range.start) - start, end: Math.min(end, range.end) - start }] : []) }
}
