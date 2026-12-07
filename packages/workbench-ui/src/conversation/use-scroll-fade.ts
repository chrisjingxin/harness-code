/**
 * 滚动容器边缘渐隐与贴底跟随控制。
 *
 * 1. 功能定义：监听容器滚动与尺寸变化，输出顶部/底部渐隐标记（`fadeTop`/`fadeBottom`）；
 *    开启 `followBottom` 时，仅当用户未主动向上滚离底部（距底 < 24px）才自动滚动到最新底部。
 * 2. 协作边界：供工具组列表、工具输出展开区及长推理内容共用，避免各处重复绑定滚动监听。
 */
import { useEffect, useRef, useState } from "react"
import type { RefObject } from "react"

/** 绑定滚动容器并追踪顶部/底部渐隐与贴底跟随状态；`refreshKey` 变化时重算可见边缘。 */
export function useScrollFade(options: {
  readonly enabled: boolean
  readonly followBottom?: boolean
  readonly refreshKey?: string | number | boolean
}): {
  readonly ref: RefObject<HTMLDivElement | null>
  readonly fadeTop: boolean
  readonly fadeBottom: boolean
} {
  const { enabled, followBottom = false, refreshKey } = options
  const ref = useRef<HTMLDivElement | null>(null)
  const stuckToBottom = useRef(true)
  const [fadeTop, setFadeTop] = useState(false)
  const [fadeBottom, setFadeBottom] = useState(false)

  useEffect(() => {
    const element = ref.current
    if (!enabled || !element) {
      setFadeTop(false)
      setFadeBottom(false)
      return
    }
    if (followBottom && stuckToBottom.current) {
      element.scrollTop = element.scrollHeight
    }
    const update = () => {
      const remaining = element.scrollHeight - element.scrollTop - element.clientHeight
      stuckToBottom.current = remaining < 24
      setFadeTop(element.scrollTop > 4)
      setFadeBottom(remaining > 4)
    }
    update()
    element.addEventListener("scroll", update, { passive: true })
    const resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null
    resizeObserver?.observe(element)
    return () => {
      element.removeEventListener("scroll", update)
      resizeObserver?.disconnect()
    }
  }, [enabled, followBottom, refreshKey])

  return { ref, fadeTop, fadeBottom }
}
