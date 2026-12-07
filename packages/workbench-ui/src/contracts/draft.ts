/** 草稿图片与划选批注的纯数据契约，供存储和视图共用。 */
/** 单条草稿划选注释的数量、正文长度、批注长度与来源长度上限。 */
export const MAX_DRAFT_ANNOTATIONS = 20
export const MAX_DRAFT_ANNOTATION_TEXT_CHARS = 4000
export const MAX_DRAFT_ANNOTATION_COMMENT_CHARS = 2000
export const MAX_DRAFT_ANNOTATION_SOURCE_CHARS = 512

/** 输入区粘贴图片的数量、字节上限与支持的 MIME 白名单。 */
export const IMAGE_ATTACHMENT_MAX_EDGE = 2000
export const MAX_DRAFT_IMAGES = 6
export const MAX_SINGLE_IMAGE_BYTES = 4 * 1024 * 1024
export const MAX_TOTAL_IMAGE_BYTES = 5 * 1024 * 1024
export const SUPPORTED_DRAFT_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const
export type DraftImageMimeType = (typeof SUPPORTED_DRAFT_IMAGE_MIME_TYPES)[number]

/** 会话草稿或已发送消息中的轻量图片引用，实际字节由应用保存。 */
export interface DraftImage {
  readonly id: string
  readonly name: string
  readonly mimeType: DraftImageMimeType
  readonly sizeBytes: number
  readonly width?: number
  readonly height?: number
}

/** 会话草稿中保存的一条划选摘录注释。 */
export interface DraftAnnotation {
  readonly id: string
  readonly selectedText: string
  readonly comment?: string
  readonly sourceLabel?: string
}

/** 图片加载端口返回的字节和媒体类型，由浏览器创建临时预览地址。 */
export type ImagePreviewData = {
  readonly bytes: Uint8Array
  readonly mimeType: string
}

/** 供应用暂存的图片内容。解码尺寸可由浏览器先行提供。 */
export type DraftImageInput = {
  readonly bytes: Uint8Array
  readonly mimeType: string
  readonly name?: string
  readonly width?: number
  readonly height?: number
}

