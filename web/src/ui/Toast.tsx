// Short-lived message (e.g. "승인했습니다") shown above the bottom bar for 3 seconds, announced politely.
//   const [toast, setToast] = useState<string | null>(null);
//   <Toast message={toast} onDone={() => setToast(null)} />
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./icons";

export function Toast({ message, onDone, duration = 3000 }: { message: string | null; onDone: () => void; duration?: number }) {
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    if (!message) return;
    const t = setTimeout(() => done.current(), duration);
    return () => clearTimeout(t);
  }, [message, duration]);
  if (typeof document === "undefined") return null;
  return createPortal(
    <div role="status" aria-live="polite">
      {message ? (
        <div className="ui-toast">
          <Icon name="check" />
          <span>{message}</span>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
