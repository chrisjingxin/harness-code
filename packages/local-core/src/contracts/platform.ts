/**
 * 【功能定义】双端差异收敛的窄平台能力端口（文件/目录选择、剪贴板、外链、主题）。
 * 【协作边界】Desktop 由 Electron 实现，Web 由浏览器 API + 服务端目录弹窗实现。
 */
export type PersonalThemeMode = "system" | "light" | "dark"

export interface PersonalThemeState {
  readonly themeMode: PersonalThemeMode
  readonly colorScheme: "light" | "dark"
}

export interface PersonalPlatformHost {
  chooseDirectory(): Promise<string | null>
  chooseFiles(): Promise<readonly string[]>
  chooseContextDirectories(): Promise<readonly string[]>
  copyText(text: string): Promise<void>
  openExternal(href: string): Promise<void>
  getThemeState?(): Promise<PersonalThemeState>
  setThemeMode?(mode: PersonalThemeMode): Promise<PersonalThemeState>
  onThemeStateChanged?(listener: (state: PersonalThemeState) => void): () => void
}
