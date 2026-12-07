/** 强调色选项与 data-accent 共用标识，颜色令牌由 colors.css 定义。 */
export const ACCENT_OPTIONS = [
  { id: "violet", label: "紫罗兰" },
  { id: "indigo", label: "靛蓝" },
  { id: "teal", label: "青碧" },
  { id: "ink", label: "墨黑" },
] as const

export type AccentId = (typeof ACCENT_OPTIONS)[number]["id"]

/** 未设置或存储值非法时回落的默认强调色。 */
export const DEFAULT_ACCENT: AccentId = "violet"

/** 校验持久化或宿主传入的值是否仍是受支持的强调色，防止旧值泄漏进 data-accent。 */
export function isAccentId(value: unknown): value is AccentId {
  return ACCENT_OPTIONS.some(option => option.id === value)
}
