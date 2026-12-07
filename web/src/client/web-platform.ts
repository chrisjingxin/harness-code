/**
 * 【功能定义】Web 浏览器环境下的 `PersonalPlatformHost` 实现：
 * 提供剪贴板复制、外部安全链接打开与 `localStorage` + 系统深浅色跟随的主题切换能力。
 */
import type {
  PersonalPlatformHost,
  PersonalThemeMode,
  PersonalThemeState,
} from "@workbench/local-core/contracts"

const THEME_STORAGE_KEY = "wb.personal.themeMode"

function readStoredThemeMode(): PersonalThemeMode {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (raw === "light" || raw === "dark" || raw === "system") return raw
  } catch {
    // 禁用存储时回退 system
  }
  return "system"
}

function resolveColorScheme(mode: PersonalThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
  }
  return "light"
}

export function createWebPlatformHost(): PersonalPlatformHost {
  const listeners = new Set<(state: PersonalThemeState) => void>()

  const currentState = (): PersonalThemeState => {
    const themeMode = readStoredThemeMode()
    return { themeMode, colorScheme: resolveColorScheme(themeMode) }
  }

  const notify = () => {
    const next = currentState()
    for (const listener of [...listeners]) {
      try { listener(next) } catch { /* ignore */ }
    }
  }

  return {
    // Web 端目录与文件选择器由 <PersonalWorkbenchApp> 内的 DirectoryPickerModal (ports.fsBrowser) 接管。
    chooseDirectory: async () => null,
    chooseFiles: async () => [],
    chooseContextDirectories: async () => [],
    async copyText(text: string): Promise<void> {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
        return
      }
      const textarea = document.createElement("textarea")
      textarea.value = text
      textarea.style.position = "fixed"
      textarea.style.opacity = "0"
      document.body.appendChild(textarea)
      textarea.select()
      try {
        document.execCommand("copy")
      } finally {
        document.body.removeChild(textarea)
      }
    },
    async openExternal(href: string): Promise<void> {
      try {
        const parsed = new URL(href, window.location.origin)
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          window.open(parsed.toString(), "_blank", "noopener,noreferrer")
        }
      } catch {
        // 忽略非法 URL
      }
    },
    getThemeState: async () => currentState(),
    async setThemeMode(mode: PersonalThemeMode): Promise<PersonalThemeState> {
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, mode)
      } catch {
        // ignore storage errors
      }
      const next = currentState()
      notify()
      return next
    },
    onThemeStateChanged(listener) {
      listeners.add(listener)
      const media = typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null
      const onMediaChange = () => {
        if (readStoredThemeMode() === "system") notify()
      }
      media?.addEventListener("change", onMediaChange)
      return () => {
        listeners.delete(listener)
        media?.removeEventListener("change", onMediaChange)
      }
    },
  }
}
