// Small modal used by approve/reject/reassign dialogs.
import type { ReactNode } from "react";

export function Modal({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  return (
    <div className="wf-modal-back" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="wf-modal" role="dialog" aria-modal="true" aria-label={title}>
        <h2 style={{ marginTop: 0 }}>{title}</h2>
        {children}
      </div>
    </div>
  );
}
