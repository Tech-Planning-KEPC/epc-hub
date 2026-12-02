// One white card with an optional section title (19px/700) and a right-aligned action (text button or Menu).
// Do not nest Sections or .card inside a Section (8.3.1-3); use <hr className="ui-divider" /> to split.
import { useId, type HTMLAttributes, type ReactNode } from "react";

interface SectionProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
  title?: ReactNode;
  /** Right end of the title row, e.g. <Menu label="영수증 1 옵션" .../> or a text Button. */
  action?: ReactNode;
  /** Heading level of the title (default 2). */
  level?: 2 | 3;
}

export function Section({ title, action, level = 2, className, children, ...rest }: SectionProps) {
  const id = useId();
  const H = level === 3 ? "h3" : "h2";
  return (
    <section {...rest} className={className ? `ui-section ${className}` : "ui-section"} aria-labelledby={title ? id : rest["aria-labelledby"]}>
      {title || action ? (
        <div className="ui-section-head">
          {title ? <H id={id}>{title}</H> : <span className="spacer" />}
          {action}
        </div>
      ) : null}
      {children}
    </section>
  );
}
