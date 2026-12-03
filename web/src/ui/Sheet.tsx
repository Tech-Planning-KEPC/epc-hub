// Confirmation / choice dialog (design 8.3.3 Sheet): bottom sheet on phones, centered 440px dialog on larger
// screens. Focus is trapped inside; Esc and backdrop click = cancel. For irreversible actions (`destructive`:
// 삭제·반려·취소) the default focus is [취소]; otherwise the first field, else the confirm button. On close focus
// returns to the element that had it when the sheet opened; if that is gone, `fallbackFocus()` is used.
//   <Sheet open={open} title="이 영수증을 삭제할까요?" destructive confirmLabel="삭제"
//          onConfirm={remove} onCancel={() => setOpen(false)} fallbackFocus={() => addButtonRef.current}>
//     영수증 2의 사진과 입력한 내용이 지워집니다.
//   </Sheet>
import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button, type ButtonVariant } from "./Button";
import { canFocus, focusables, trapTab } from "./focus";
import { useT } from "../i18n";

interface SheetProps {
  open: boolean;
  title: ReactNode;
  children?: ReactNode;
  /** Called for [취소], Esc and backdrop click. The parent sets open=false. */
  onCancel: () => void;
  /** Omit to show only the cancel button (then labelled `cancelLabel`, e.g. "닫기"). */
  onConfirm?: () => void;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Irreversible action: red confirm button and default focus on cancel. */
  destructive?: boolean;
  confirmVariant?: ButtonVariant;
  /** Confirm in progress: shows "처리 중…"; Esc/backdrop are ignored while busy. */
  busy?: boolean;
  confirmDisabled?: boolean;
  /** Where focus goes on close when the opener no longer exists (e.g. the next card or [+ 영수증 추가]). */
  fallbackFocus?: () => HTMLElement | null | undefined;
  /** Custom footer instead of the two buttons. */
  footer?: ReactNode;
  /** Element id inside the sheet to focus first (overrides the default rule). */
  initialFocusId?: string;
}

export function Sheet(props: SheetProps) {
  if (!props.open || typeof document === "undefined") return null;
  return createPortal(<SheetDialog {...props} />, document.body);
}

function SheetDialog({
  title, children, onCancel, onConfirm, confirmLabel, cancelLabel, destructive, confirmVariant,
  busy, confirmDisabled, fallbackFocus, footer, initialFocusId,
}: SheetProps) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const opener = useRef<Element | null>(null);
  const latest = useRef({ onCancel, busy, fallbackFocus });
  latest.current = { onCancel, busy, fallbackFocus };

  // Remember the opener, make the app behind inert, set the initial focus; undo all on close.
  useLayoutEffect(() => {
    opener.current = document.activeElement;
    const app = document.getElementById("root");
    const wasInert = app?.inert ?? false;
    if (app) app.inert = true;
    const root = ref.current!;
    const byId = initialFocusId ? document.getElementById(initialFocusId) : null;
    const body = root.querySelector<HTMLElement>(".ui-sheet-body");
    const firstField = body ? focusables(body)[0] : undefined;
    const target = byId ?? (destructive ? cancelRef.current : firstField ?? confirmRef.current ?? cancelRef.current);
    target?.focus();
    return () => {
      if (app) app.inert = wasInert;
      const back = opener.current;
      // After React commits the parent's update (the opener may have re-rendered or been removed).
      requestAnimationFrame(() => {
        const el = canFocus(back) ? back : latest.current.fallbackFocus?.();
        el?.focus();
      });
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !latest.current.busy) {
        e.stopPropagation();
        latest.current.onCancel();
      } else if (ref.current) trapTab(e, ref.current);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="ui-sheet-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onCancel(); }}>
      <div ref={ref} className="ui-sheet" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <h2 id={titleId}>{title}</h2>
        <div className="ui-sheet-body">{children}</div>
        {footer ?? (
          <div className="ui-sheet-actions">
            <Button ref={cancelRef} variant="secondary" onClick={onCancel} disabled={busy}>
              {cancelLabel ?? (onConfirm ? t("kit.cancel") : t("kit.close"))}
            </Button>
            {onConfirm ? (
              <Button
                ref={confirmRef} variant={confirmVariant ?? (destructive ? "danger-solid" : "primary")} block={false}
                onClick={onConfirm} busy={busy} disabled={confirmDisabled}
              >
                {confirmLabel ?? t("kit.confirm")}
              </Button>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
