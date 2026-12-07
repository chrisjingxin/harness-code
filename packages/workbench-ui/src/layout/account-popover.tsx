/** 浮动账号面板由应用提供登录信息和账户动作，并直接使用受控主题值。 */
import { IconCheck, IconDeviceDesktop, IconMoon, IconSun } from "@tabler/icons-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactElement, ReactNode } from "react";
import { safeAvatarUrl } from "../common/index.js";

export type AccountThemeMode = "system" | "light" | "dark";

export type AccountPopoverAction = {
  readonly id: string
  readonly label: string
  readonly icon?: ReactNode
  readonly danger?: boolean
  readonly onSelect: () => void
}

export type AccountPopoverProps = {
  readonly open: boolean;
  readonly anchorEl: HTMLElement | null;
  readonly displayName: string;
  readonly avatarUrl?: string | null;
  readonly statusText?: string;
  readonly themeMode: AccountThemeMode;
  readonly onSetThemeMode: (mode: AccountThemeMode) => void;
  readonly actions?: readonly AccountPopoverAction[];
  readonly onClose: () => void;
};

export function AccountPopover({
  open,
  anchorEl,
  displayName,
  avatarUrl,
  statusText,
  themeMode,
  onSetThemeMode,
  actions = [],
  onClose,
}: AccountPopoverProps): ReactElement | null {
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; bottom: number }>({ left: 66, bottom: 12 });
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);

  useLayoutEffect(() => {
    if (!open || !anchorEl) return;
    const syncPos = () => {
      const rect = anchorEl.getBoundingClientRect();
      setPos({
        left: Math.round(rect.right + 10),
        bottom: Math.round(Math.max(12, window.innerHeight - rect.bottom)),
      });
    };
    syncPos();
    window.addEventListener("resize", syncPos);
    return () => window.removeEventListener("resize", syncPos);
  }, [open, anchorEl]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (popRef.current?.contains(target) || anchorEl?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        anchorEl?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, anchorEl, onClose]);

  if (!open) return null;

  const candidate = safeAvatarUrl(avatarUrl);
  const src = candidate && brokenUrl !== candidate ? candidate : null;
  const initial = (displayName || "?").slice(0, 1);
  const themes: ReadonlyArray<{ id: AccountThemeMode; label: string; Icon: typeof IconSun }> = [
    { id: "system", label: "系统", Icon: IconDeviceDesktop },
    { id: "light", label: "浅色", Icon: IconSun },
    { id: "dark", label: "深色", Icon: IconMoon },
  ];

  return (
    <div
      ref={popRef}
      className="user-popover"
      role="dialog"
      aria-label="账号与外观设置"
      style={{ left: pos.left, bottom: pos.bottom }}
    >
      <div className="user-pop-head">
        <span className="lf-av-wrap">
          {src ? (
            <img
              className="av"
              src={src}
              alt={displayName}
              style={{ ["--av" as string]: "34px" }}
              onError={() => setBrokenUrl(candidate)}
            />
          ) : (
            <span className="av-fallback" data-self="true" style={{ ["--av" as string]: "34px" }}>
              {initial}
            </span>
          )}
        </span>
        <div className="user-pop-identity">
          <strong>{displayName}</strong>
          {statusText && <span className="meta">{statusText}</span>}
        </div>
      </div>

      <div className="user-pop-section">
        <span className="meta">外观主题</span>
        <div className="seg user-pop-theme-seg" role="radiogroup" aria-label="外观主题">
          {themes.map(({ id, label, Icon }) => {
            const active = themeMode === id;
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={active}
                className={active ? "is-active" : undefined}
                onClick={() => onSetThemeMode(id)}
              >
                <Icon size={12} aria-hidden="true" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {actions.length > 0 && <div className="user-pop-section user-pop-actions">
        {actions.map(action => (
          <button key={action.id} type="button" className={`user-pop-item${action.danger ? " is-danger" : ""}`}
            onClick={() => { onClose(); action.onSelect() }}>
            {action.icon}
            <span>{action.label}</span>
            {!action.danger && <IconCheck size={13} className="user-pop-arrow" style={{ opacity: 0 }} aria-hidden="true" />}
          </button>
        ))}
      </div>}
    </div>
  );
}
