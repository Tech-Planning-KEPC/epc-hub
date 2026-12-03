// Loading indicators (design 8.3.3): Spinner for a spot, Skeleton for list/card placeholders.
import { useT } from "../i18n";

/** Round spinner. With `label` it is announced (role=status); otherwise decorative. */
export function Spinner({ label, className }: { label?: string; className?: string }) {
  const cls = className ? `ui-spinner ${className}` : "ui-spinner";
  if (!label) return <span className={cls} aria-hidden="true" />;
  return (
    <span role="status" className="row">
      <span className={cls} aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** Grey placeholder bars while loading. `variant="row"` draws list-row-sized blocks. */
export function Skeleton({ rows = 3, variant = "line", label }: { rows?: number; variant?: "line" | "row"; label?: string }) {
  const t = useT();
  return (
    <div className="ui-skeleton" role="status">
      <span className="sr-only">{label ?? t("kit.loading")}</span>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} aria-hidden="true" className={variant === "row" ? "ui-skeleton-bar row" : i === rows - 1 ? "ui-skeleton-bar short" : "ui-skeleton-bar"} />
      ))}
    </div>
  );
}
