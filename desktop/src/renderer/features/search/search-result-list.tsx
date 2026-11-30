/** 原命令面板中的结果区；只输出定位/引用/更多意图，渲染 React 转义的短文字。 */
import type { DesktopSearchHit, DesktopSearchKind, DesktopSearchResponse } from "../../../shared/search-host.js"
import { canQuoteSearchHit } from "./search-navigation.js"
import { orderedSearchGroups, SEARCH_LABELS, searchSnippetParts } from "./search-model.js"
import "./search.css"

export function SearchResultList({ response, pending, activeKey, onOpen, onQuote, onMore }: {
  readonly response: DesktopSearchResponse
  readonly activeKey?: string
  readonly pending: boolean
  readonly onOpen: (hit: DesktopSearchHit) => void
  readonly onQuote: (hit: DesktopSearchHit) => void
  readonly onMore: (source: DesktopSearchKind) => void
}) {
  const groups = orderedSearchGroups(response.groups)
  const visibleGroups = groups.filter(group => group.items.length > 0 || group.nextAfter
    || response.sources.some(status => status.source === group.source && status.state !== "ready"))
  const empty = !pending && groups.every(group => !group.items.length && !group.nextAfter)
    && response.sources.length > 0 && response.sources.every(status => status.state === "ready")
    && response.indexStatus.state === "ready"
  return <div className="search-results" aria-busy={pending}>
    {visibleGroups.map(group => <section key={group.source} aria-label={SEARCH_LABELS[group.source]}>
      <div className="search-results-heading">{SEARCH_LABELS[group.source]}</div>
      {group.items.map(hit => <div className={`search-result${activeKey === hit.key ? " is-hl" : ""}`} key={hit.key}>
        <button className="search-result-open" type="button" onClick={() => onOpen(hit)} onKeyDown={event => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing && canQuoteSearchHit(hit)) {
            event.preventDefault(); event.stopPropagation(); onQuote(hit)
          }
        }}>
          <span className="search-result-title">{hit.title}</span>
          <span className="search-result-meta">{[hit.workspaceName, hit.projectName, hit.bodyAvailability === "needs_sync" ? "未同步" : null, hit.historyTrimmed ? "历史已裁剪" : null].filter(Boolean).join(" · ")}</span>
          <span className="search-result-snippet">{searchSnippetParts(hit).map((part, index) => part.marked ? <mark key={index}>{part.text}</mark> : <span key={index}>{part.text}</span>)}</span>
        </button>
        {canQuoteSearchHit(hit) && <button type="button" className="wb-button wb-button-quiet wb-button-small search-result-quote" onClick={() => onQuote(hit)} aria-label={`引用：${hit.title}`}>引用</button>}
      </div>)}
      {response.sources.filter(status => status.source === group.source && status.state !== "ready").map(status => <p className="search-results-status" role="status" key={status.source}>{status.message}</p>)}
      {group.nextAfter && <button type="button" className="wb-button wb-button-quiet wb-button-small search-results-more" disabled={pending} onClick={() => onMore(group.source)}>更多</button>}
    </section>)}
    {response.sources.filter(status => status.state !== "ready" && !groups.some(group => group.source === status.source)).map(status =>
      <p className="search-results-status" role="status" key={status.source}>{SEARCH_LABELS[status.source]} · {status.message}</p>)}
    {empty && <p className="search-results-empty" role="status">{response.indexStatus.incomplete ? "当前已索引内容中没有匹配结果。" : "没有匹配结果。"}</p>}
    {response.indexStatus.state !== "ready" && <p className="search-results-status" role="status">{response.indexStatus.message}</p>}
    {response.indexStatus.incomplete && <p className="search-results-status" role="status">本机索引未覆盖全部历史，可打开原会话查看。</p>}
  </div>
}
