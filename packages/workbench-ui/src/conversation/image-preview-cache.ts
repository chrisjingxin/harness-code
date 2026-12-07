/** 浏览器图片预览缓存，按调用方提供的身份键隔离，合并同一图片的并发读取。 */
import type { ImagePreviewData } from "../contracts/index.js"

export interface ImagePreviewCache {
  prime(ownerId: string, imageId: string, url: string): void
  get(ownerId: string, imageId: string): string | undefined
  resolve(
    ownerId: string,
    imageId: string,
    reader: (imageId: string) => Promise<ImagePreviewData | null>,
  ): Promise<string | null>
  revoke(ownerId: string, imageId: string): void
  revokeAll(): void
}

function cacheKey(ownerId: string, imageId: string): string {
  return `${ownerId}\u0000${imageId}`
}

export function createImagePreviewCache(): ImagePreviewCache {
  const urls = new Map<string, string>()
  const inflight = new Map<string, Promise<string | null>>()

  const revokeUrl = (url: string) => {
    if (url.startsWith("blob:") && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      try {
        URL.revokeObjectURL(url)
      } catch {
        // 忽略重复释放错误。
      }
    }
  }

  return {
    prime(ownerId, imageId, url) {
      const key = cacheKey(ownerId, imageId)
      const prev = urls.get(key)
      if (prev && prev !== url) {
        revokeUrl(prev)
      }
      urls.set(key, url)
    },

    get(ownerId, imageId) {
      return urls.get(cacheKey(ownerId, imageId))
    },

    async resolve(ownerId, imageId, reader) {
      const key = cacheKey(ownerId, imageId)
      const cached = urls.get(key)
      if (cached) return cached

      const pending = inflight.get(key)
      if (pending) return pending

      const task = Promise.resolve().then(async () => {
        try {
          const loaded = await reader(imageId)
          if (inflight.get(key) !== task || !loaded || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
            return null
          }
          // 拷贝为标准 ArrayBuffer 视图构造 Blob，避免共享或只读类型收窄告警。
          const copy = new Uint8Array(loaded.bytes.byteLength)
          copy.set(loaded.bytes)
          const blob = new Blob([copy], { type: loaded.mimeType })
          const url = URL.createObjectURL(blob)
          const existing = urls.get(key)
          if (existing) {
            revokeUrl(url)
            return existing
          }
          urls.set(key, url)
          return url
        } catch {
          return null
        } finally {
          if (inflight.get(key) === task) inflight.delete(key)
        }
      })

      inflight.set(key, task)
      return task
    },

    revoke(ownerId, imageId) {
      const key = cacheKey(ownerId, imageId)
      inflight.delete(key)
      const url = urls.get(key)
      if (!url) return
      urls.delete(key)
      revokeUrl(url)
    },

    revokeAll() {
      for (const url of urls.values()) {
        revokeUrl(url)
      }
      urls.clear()
      inflight.clear()
    },
  }
}
