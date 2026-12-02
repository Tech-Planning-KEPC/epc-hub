// Screen title (h1, 24px/700) with an optional one-line subtitle (15px).
import type { ReactNode } from "react";

export function PageTitle({ children, sub, id }: { children: ReactNode; sub?: ReactNode; id?: string }) {
  return (
    <div className="ui-page-title">
      <h1 id={id}>{children}</h1>
      {sub ? <p>{sub}</p> : null}
    </div>
  );
}
