/** 桌面账号入口。显示状态和操作来自当前登录态，弹层交由通用组件。 */
import { IconLogout, IconSettings } from "@tabler/icons-react"
import { useRef, useState } from "react"
import { safeAvatarUrl } from "@workbench/workbench-ui/common"
import { AccountPopover, type AccountThemeMode } from "@workbench/workbench-ui/layout"

export function WorkbenchAccountMenu({ displayName, avatarUrl, statusText, offline, themeMode,
  onSetThemeMode, onSettings, onSignOut }: {
  displayName: string
  avatarUrl?: string | null
  statusText: string
  offline: boolean
  themeMode: AccountThemeMode
  onSetThemeMode: (mode: AccountThemeMode) => void
  onSettings: () => void
  onSignOut: () => void
}) {
  const [open, setOpen] = useState(false)
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null)
  const anchorRef = useRef<HTMLButtonElement>(null)
  const candidate = safeAvatarUrl(avatarUrl)
  const src = candidate && brokenUrl !== candidate ? candidate : null
  return <>
    <button ref={anchorRef} type="button" className="rail-avatar-btn" title={`${displayName} · 外观与账号`}
      aria-label="个人账号与外观设置" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(previous => !previous)}>
      {src
        ? <img className="av" src={src} alt={displayName} style={{ ["--av" as string]: "30px" }}
            onError={() => setBrokenUrl(candidate)} />
        : <span className="av-fallback" data-self="true" style={{ ["--av" as string]: "30px" }}>{(displayName || "?").slice(0, 1)}</span>}
      <span className={`av-role-dot${offline ? " solo" : ""}`} aria-hidden="true" />
    </button>
    <AccountPopover open={open} anchorEl={anchorRef.current} displayName={displayName} avatarUrl={avatarUrl}
      statusText={statusText} themeMode={themeMode} onSetThemeMode={onSetThemeMode} onClose={() => setOpen(false)}
      actions={[
        { id: "settings", label: "管理与设置", icon: <IconSettings size={15} aria-hidden="true" />, onSelect: onSettings },
        { id: "logout", label: "退出登录", icon: <IconLogout size={15} aria-hidden="true" />, danger: true, onSelect: onSignOut },
      ]} />
  </>
}
