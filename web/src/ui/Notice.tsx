// In-screen notice box (design 8.3.3 Notice): icon + one or two lines on a weak background, no border.
// tone: info (blue), success (green), warn (yellow), error (red). `live` announces it when it appears.
import type { ReactNode } from "react";
import { Icon, type IconName } from "./icons";
import { Spinner } from "./Spinner";

export type NoticeTone = "info" | "success" | "warn" | "error";
const ICON: Record<NoticeTone, IconName> = { info: "info", success: "check", warn: "alert", error: "alert" };

interface NoticeProps {
  tone?: NoticeTone;
  title?: ReactNode;
  children?: ReactNode;
  /** Right-side or trailing action, e.g. a text Button "지우기". */
  action?: ReactNode;
  /** Announce on appearance: errors use role=alert, others role=status. */
  live?: boolean;
  loading?: boolean;
  className?: string;
  id?: string;
}

export function Notice({ tone = "info", title, children, action, live, loading, className, id }: NoticeProps) {
  const role = live ? (tone === "error" ? "alert" : "status") : undefined;
  return (
    <div id={id} role={role} className={["ui-notice", tone, className ?? ""].filter(Boolean).join(" ")}>
      {loading ? <Spinner /> : <Icon name={ICON[tone]} />}
      <div className="ui-notice-body">
        {title ? <div className="ui-notice-title">{title}</div> : null}
        {children}
      </div>
      {action}
    </div>
  );
}
