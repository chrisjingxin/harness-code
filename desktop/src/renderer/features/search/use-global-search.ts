/**
 * 现有命令面板的搜索状态：明确非空输入 → 200 ms 防抖 → 具名宿主 → 丢弃过期响应。
 * 关闭、账号/服务/筛选变化立即隐藏旧结果；不注册快捷键、不请求 history、不创建引用或发送草稿。
 */
import { useEffect, useRef, useState } from "react"
import type { DesktopSearchKind, DesktopSearchRequest, DesktopSearchResponse, LocalSearchIndexStatus, SearchHost } from "../../../shared/search-host.js"

interface SearchState { readonly signature: string; readonly response: DesktopSearchResponse | null; readonly pending: boolean; readonly message: string }
/** identityKey 必须包含账号与服务代次，由原工作台装配提供，不能只使用当前 Workspace。 */
export function useGlobalSearch(host: SearchHost | null, open: boolean, identityKey: string, request: DesktopSearchRequest) {
  const signature = JSON.stringify([identityKey, request.query, request.workspaceId, request.projectId, request.types])
  const [state, setState] = useState<SearchState>({ signature: "", response: null, pending: false, message: "" })
  const [indexStatus, setIndexStatus] = useState<LocalSearchIndexStatus | null>(null)
  const serial = useRef(0)
  const current = useRef({ signature, open }); current.current = { signature, open }
  useEffect(() => {
    const id = ++serial.current
    setState({ signature, response: null, pending: !!host && !!request.query.trim() && open, message: "" })
    if (!host || !open || !request.query.trim()) return
    const timer = setTimeout(() => {
      void host.query(request).then(result => {
        if (id !== serial.current || !current.current.open || current.current.signature !== signature) return
        setState({ signature, response: result.ok ? result.value : null, pending: false, message: result.ok ? "" : result.error.message })
        if (result.ok) setIndexStatus(result.value.indexStatus)
      }).catch(() => {
        if (id === serial.current) setState({ signature, response: null, pending: false, message: "搜索暂时不可用，请重试。" })
      })
    }, 200)
    return () => { clearTimeout(timer); ++serial.current }
  }, [host, open, signature])
  useEffect(() => {
    setIndexStatus(null)
    return host?.onChanged(status => { if (current.current.open) setIndexStatus(status) })
  }, [host, identityKey])
  const visible = open && state.signature === signature ? state : { signature, response: null, pending: false, message: "" }
  /** 显式“更多”才续一组；新查询会使该续页的结果失效。 */
  const loadMore = async (source: DesktopSearchKind) => {
    const group = visible.response?.groups.find(item => item.source === source)
    if (!host || visible.pending || !group?.nextAfter) return
    const id = ++serial.current
    setState(previous => ({ ...previous, pending: true, message: "" }))
    try {
      const result = await host.query({ ...request, after: { source, cursor: group.nextAfter } })
      if (id !== serial.current || current.current.signature !== signature || !current.current.open) return
      setState(previous => {
        if (!result.ok) return { ...previous, pending: false, message: result.error.message }
        const next = result.value.groups.find(item => item.source === source)
        if (!next || !previous.response) return { ...previous, pending: false }
        return { signature, pending: false, message: "", response: { ...result.value, groups: previous.response.groups.map(item => item.source === source ? { ...next, items: [...item.items, ...next.items] } : item) } }
      })
    } catch { if (id === serial.current) setState(previous => ({ ...previous, pending: false, message: "无法继续读取，请重试。" })) }
  }
  return { ...visible, indexStatus: state.signature === signature ? indexStatus : null, loadMore }
}
