// Preserve custom controls while sharing the common dialog behavior.
import type { ReactNode } from "react";
import { Sheet } from "../../ui";

export function Modal({ title, children, onClose, busy, destructive }: {
  title: string; children: ReactNode; onClose: () => void; busy?: boolean; destructive?: boolean;
}) {
  return <Sheet open title={title} onCancel={onClose} busy={busy} destructive={destructive} className="wf-modal" footer={<></>}>
    {children}
  </Sheet>;
}
