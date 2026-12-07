/** 窄图标导航栏。应用传入入口顺序、当前选中项、提示与操作。 */
import type { ReactElement, ReactNode } from "react"

export type RailNavItem = {
  readonly id: string
  readonly label: string
  readonly title?: string
  readonly icon: ReactNode
  readonly active?: boolean
  readonly badge?: number
  readonly dot?: "accent" | "warn"
  readonly onSelect: () => void
}

export type WorkbenchRailProps = {
  readonly items: readonly RailNavItem[]
  readonly utilityItems?: readonly RailNavItem[]
  readonly brand?: ReactNode
  readonly footer?: ReactNode
}

function RailButton({ item }: { item: RailNavItem }) {
  return (
    <button
      type="button"
      className={`rail-btn${item.active ? " is-active" : ""}`}
      title={item.title ?? item.label}
      aria-label={item.label}
      aria-current={item.active ? "page" : undefined}
      onClick={item.onSelect}
    >
      {item.icon}
      {item.badge !== undefined && item.badge > 0 ? (
        <span className="rail-badge" aria-label={`${item.badge} 项待处理`}>{item.badge > 99 ? "99+" : item.badge}</span>
      ) : item.dot ? (
        <span className={`rail-dot${item.dot === "warn" ? " is-warn" : ""}`} aria-hidden="true" />
      ) : null}
    </button>
  )
}

/** 主导航始终占据上部，附加动作与账号入口放在下部。 */
export function WorkbenchRail({ items, utilityItems = [], brand, footer }: WorkbenchRailProps): ReactElement {
  return (
    <aside className="lf-rail" aria-label="全局业务导航">
      <div className="lf-rail-macos-spacer" aria-hidden="true" />
      {brand}
      <nav className="rail-nav" aria-label="主导航">
        {items.map(item => <RailButton key={item.id} item={item} />)}
      </nav>
      <div className="rail-spacer" />
      {(utilityItems.length > 0 || footer) && <div className="rail-sep" role="separator" />}
      {utilityItems.map(item => <RailButton key={item.id} item={item} />)}
      {footer}
    </aside>
  )
}
