/**
 * 【功能定义】浏览器与 Node 共用的纯 RPC 二进制 JSON 编解码器：
 * 无损往返 `Uint8Array`（如粘贴图片字节）与 `{ __wbBytesBase64: string }`，零 Node/DOM 全局对象依赖。
 */

const BYTES_TAG = "__wbBytesBase64"

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let binary = ""
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

function base64ToUint8(encoded: string): Uint8Array {
  const binary = atob(encoded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

function isTaggedBytes(value: unknown): value is { readonly [BYTES_TAG]: string } {
  return (
    typeof value === "object"
    && value !== null
    && !Array.isArray(value)
    && typeof (value as Record<string, unknown>)[BYTES_TAG] === "string"
    && Object.keys(value).length === 1
  )
}

export function encodePersonalRpcJson(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { [BYTES_TAG]: uint8ToBase64(value) }
  }
  if (Array.isArray(value)) {
    return value.map(item => encodePersonalRpcJson(item))
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        out[key] = encodePersonalRpcJson(entry)
      }
    }
    return out
  }
  return value
}

export function decodePersonalRpcJson(value: unknown): unknown {
  if (isTaggedBytes(value)) {
    return base64ToUint8(value[BYTES_TAG])
  }
  if (Array.isArray(value)) {
    return value.map(item => decodePersonalRpcJson(item))
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      out[key] = decodePersonalRpcJson(entry)
    }
    return out
  }
  return value
}
