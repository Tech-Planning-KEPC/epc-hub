// One list row (design 8.3.3 ListRow): title (claim no., 17/700) + badge, a secondary line, amount and ›.
// Renders a router Link when `to` is given, else a button. Wrap rows in <div className="ui-list">.
// The title is a <strong> so existing E2E selectors (a.list-item > strong) keep working; pass
// className="list-item" where those selectors are used.
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { Icon } from "./icons";

interface ListRowProps {
  title: ReactNode;
  badge?: ReactNode;
  sub?: ReactNode;
  amount?: ReactNode;
  to?: string;
  onClick?: () => void;
  /** Highlights the row (selected in a list + detail layout); sets aria-current. */
  active?: boolean;
  className?: string;
}

export function ListRow({ title, badge, sub, amount, to, onClick, active, className }: ListRowProps) {
  const cls = ["ui-listrow", active ? "active" : "", className ?? ""].filter(Boolean).join(" ");
  const body = (
    <>
      <span className="ui-listrow-main">
        <span className="ui-listrow-top">
          <strong className="ui-listrow-title">{title}</strong>
          {badge}
        </span>
        {sub ? <span className="ui-listrow-sub">{sub}</span> : null}
      </span>
      {amount != null ? <span className="ui-listrow-amount">{amount}</span> : null}
      <Icon name="chevron-right" className="ui-listrow-chevron" />
    </>
  );
  if (to) {
    return (
      <Link to={to} className={cls} aria-current={active ? "page" : undefined} onClick={onClick}>
        {body}
      </Link>
    );
  }
  return (
    <button type="button" className={cls} aria-current={active ? "true" : undefined} onClick={onClick}>
      {body}
    </button>
  );
}
