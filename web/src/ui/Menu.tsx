// [⋯] menu (design 8.3.3 Menu): a button with an accessible name (`label`, e.g. "영수증 1 옵션") opening a
// small list of 48px items. Danger items go last in red. Items are actions (onSelect) or links (to).
//   <Menu label="영수증 1 옵션" items={[{ label: "위로 옮기기", onSelect: up }, { label: "이 영수증 삭제", danger: true, onSelect: del }]} />
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Icon } from "./icons";

export type MenuItem =
  | { label: ReactNode; onSelect: () => void; danger?: boolean; disabled?: boolean; icon?: ReactNode; key?: string }
  | { label: ReactNode; to: string; current?: boolean; icon?: ReactNode; key?: string }
  | { separator: true; key?: string }
  | { heading: ReactNode; key?: string };

interface MenuProps {
  /** Accessible name of the trigger button. */
  label: string;
  items: MenuItem[];
  /** Trigger content; default ⋯ icon. Visible text should be part of `label`. */
  trigger?: ReactNode;
  triggerClassName?: string;
  /** Marks the trigger as the current location (tab bar "더보기" when a page inside it is open). */
  active?: boolean;
  /** Open upwards (for menus in a bottom bar). */
  up?: boolean;
}

export function Menu({ label, items, trigger, triggerClassName, active, up }: MenuProps) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const menuId = useId();

  const entries = () => Array.from(list.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? []);
  const close = (focusTrigger: boolean) => {
    setOpen(false);
    if (focusTrigger) btn.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    entries()[0]?.focus();
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  const onListKey = (e: KeyboardEvent) => {
    const all = entries();
    const i = all.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown") { e.preventDefault(); all[(i + 1) % all.length]?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); all[(i - 1 + all.length) % all.length]?.focus(); }
    else if (e.key === "Home") { e.preventDefault(); all[0]?.focus(); }
    else if (e.key === "End") { e.preventDefault(); all[all.length - 1]?.focus(); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(true); }
    else if (e.key === "Tab") setOpen(false);
  };

  return (
    <div className="ui-menu" ref={wrap}>
      <button
        ref={btn} type="button" className={triggerClassName ?? "ui-menu-trigger"} aria-label={label}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
        aria-current={active ? "page" : undefined}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => { if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); setOpen(true); } }}
      >
        {trigger ?? <Icon name="more-horizontal" />}
      </button>
      {open ? (
        <ul ref={list} id={menuId} role="menu" aria-label={label} className={up ? "ui-menu-list up" : "ui-menu-list"} onKeyDown={onListKey}>
          {items.map((it, n) => {
            const key = it.key ?? String(n);
            if ("separator" in it) return <li key={key} role="separator" className="ui-menu-sep" />;
            if ("heading" in it) return <li key={key} role="presentation" className="ui-menu-heading">{it.heading}</li>;
            if ("to" in it) {
              return (
                <li key={key} role="none">
                  <Link role="menuitem" tabIndex={-1} className="ui-menu-item" to={it.to} aria-current={it.current ? "page" : undefined} onClick={() => setOpen(false)}>
                    {it.icon}{it.label}
                  </Link>
                </li>
              );
            }
            return (
              <li key={key} role="none">
                <button
                  type="button" role="menuitem" tabIndex={-1} disabled={it.disabled}
                  className={it.danger ? "ui-menu-item danger" : "ui-menu-item"}
                  onClick={() => { close(true); it.onSelect(); }}
                >
                  {it.icon}{it.label}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
