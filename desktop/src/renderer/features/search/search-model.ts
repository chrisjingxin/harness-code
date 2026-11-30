/** 原命令面板内部的纯搜索分组/片段模型；没有第二个窗口、快捷键或数据客户端。 */
import type { DesktopSearchGroup, DesktopSearchHit, DesktopSearchKind } from "../../../shared/search-host.js"
export const SEARCH_ORDER: readonly DesktopSearchKind[] = ["local_message", "shared_message", "local_memory", "knowledge", "task"]
export const SEARCH_LABELS: Record<DesktopSearchKind, string> = {
  local_message: "个人会话", shared_message: "共享会话（只读）", local_memory: "本机记忆", knowledge: "团队知识", task: "任务",
}
/** 只按完整业务定位去重；本人本机尾段不会因云端同标题被覆盖。 */
export function searchHitIdentity(hit: DesktopSearchHit): string {
  return JSON.stringify([hit.kind, hit.workspaceId, hit.projectId, hit.locator])
}
export function orderedSearchGroups(groups: readonly DesktopSearchGroup[]): readonly DesktopSearchGroup[] {
  return SEARCH_ORDER.flatMap(source => {
    const found = groups.find(group => group.source === source)
    if (!found) return []
    const seen = new Set<string>()
    return [{ ...found, items: found.items.filter(item => { const key = searchHitIdentity(item); if (seen.has(key)) return false; seen.add(key); return true }) }]
  })
}
/** 对服务端/本机范围做防御裁剪后分成纯文本片段，不解释 HTML。 */
export function searchSnippetParts(hit: DesktopSearchHit): readonly { readonly text: string; readonly marked: boolean }[] {
  const result: { text: string; marked: boolean }[] = []
  let offset = 0
  for (const range of [...hit.matchRanges].sort((a, b) => a.start - b.start)) {
    if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end)) continue
    const start = Math.max(offset, range.start), end = Math.min(hit.snippet.length, range.end)
    if (start >= end) continue
    if (start > offset) result.push({ text: hit.snippet.slice(offset, start), marked: false })
    result.push({ text: hit.snippet.slice(start, end), marked: true }); offset = end
  }
  if (offset < hit.snippet.length) result.push({ text: hit.snippet.slice(offset), marked: false })
  return result
}
