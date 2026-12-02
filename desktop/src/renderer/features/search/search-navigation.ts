/** 搜索只生成受控页面意图；真正导航、授权读取和草稿合并仍由原工作台装配完成。 */
import type { DesktopSearchHit, DesktopSearchLocator } from "../../../shared/search-host.js"

/** 复用原时间线稳定条目 ID，不接受 CSS selector 或 DOM 路径。 */
export function searchTimelineEntryId(locator: DesktopSearchLocator): string | null {
  if (locator.kind === "shared_message") return locator.sequence === null ? null : `seq-${locator.sequence}`
  if (locator.kind !== "local_message" || locator.field === "title" || !locator.turnId) return null
  const suffix = locator.field === "followup" || locator.field === "tool" ? `${locator.field}:${locator.itemIndex}` : locator.field
  return `local-turn:${locator.turnId}:${suffix}`
}
/** 未同步来源只能先进入原预览/明确同步流程，函数本身不下载正文或创建实体。 */
export function canQuoteSearchHit(hit: DesktopSearchHit): boolean {
  return hit.kind !== "task" && hit.bodyAvailability !== "metadata_only" && !(hit.locator.kind === "local_message" && hit.locator.field === "title")
}
