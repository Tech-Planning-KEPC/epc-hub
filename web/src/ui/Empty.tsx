// Empty list state: grey icon + one line + optional single action.
import type { ReactNode } from "react";
import { Icon, type IconName } from "./icons";

export function Empty({ icon = "inbox", children, action }: { icon?: IconName; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="ui-empty">
      <Icon name={icon} />
      <p>{children}</p>
      {action}
    </div>
  );
}
