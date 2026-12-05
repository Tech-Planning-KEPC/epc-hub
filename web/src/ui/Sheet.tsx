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
  className?: string;
  dismissible?: boolean;
}

interface SheetLayer {
  backdrop: HTMLDivElement;
  dialog: HTMLDivElement;
  focusInitial: () => void;
}

const layers: SheetLayer[] = [];
let appWasInert = false;
const topLayer = () => layers.at(-1);

function updateActiveLayer() {
  const app = document.getElementById("root");
  if (app) app.inert = layers.length > 0 || appWasInert;
  const top = topLayer();
  for (const layer of layers) {
    layer.backdrop.inert = layer !== top;
    if (layer === top) layer.backdrop.removeAttribute("aria-hidden");
  }
}

export function Sheet(props: SheetProps) {
  if (!props.open || typeof document === "undefined") return null;
  return createPortal(<SheetDialog {...props} />, document.body);
}

function SheetDialog({
  title, children, onCancel, onConfirm, confirmLabel, cancelLabel, destructive, confirmVariant,
  busy, confirmDisabled, fallbackFocus, footer, initialFocusId, className, dismissible = true,
}: SheetProps) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const layerRef = useRef<SheetLayer | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const opener = useRef<Element | null>(null);
  const latest = useRef({ onCancel, busy, fallbackFocus, dismissible });
  latest.current = { onCancel, busy, fallbackFocus, dismissible };

  useLayoutEffect(() => {
    const root = ref.current!;
    const previous = document.activeElement;
    if (!root.contains(previous)) opener.current = previous;
    const layer: SheetLayer = {
      dialog: root,
      backdrop: backdrop.current!,
      focusInitial: () => {
        const byId = initialFocusId ? document.getElementById(initialFocusId) : null;
        const body = root.querySelector<HTMLElement>(".ui-sheet-body");
        const firstField = body ? focusables(body)[0] : undefined;
        const target = [byId, destructive ? cancelRef.current : firstField, confirmRef.current, cancelRef.current, heading.current]
          .find((element) => canFocus(element ?? null) && root.contains(element!));
        target?.focus();
      },
    };
    if (layers.length === 0) appWasInert = document.getElementById("root")?.inert ?? false;
    layerRef.current = layer;
    layers.push(layer);
    updateActiveLayer();
    layer.focusInitial();
    for (const lowerLayer of layers.slice(0, -1)) lowerLayer.backdrop.setAttribute("aria-hidden", "true");
    return () => {
      const wasTop = topLayer() === layer;
      const index = layers.indexOf(layer);
      if (index >= 0) layers.splice(index, 1);
      layerRef.current = null;
      updateActiveLayer();
      if (!wasTop) return;
      const next = topLayer();
      requestAnimationFrame(() => {
        if (topLayer() !== next) return;
        const back = opener.current;
        const fallback = latest.current.fallbackFocus?.() ?? null;
        const target = [back, fallback].find((element) => canFocus(element) && (!next || next.dialog.contains(element)));
        if (target && canFocus(target)) target.focus();
        else if (next && !next.dialog.contains(document.activeElement)) next.focusInitial();
      });
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const layer = layerRef.current;
      if (!layer || topLayer() !== layer) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (latest.current.dismissible && !latest.current.busy) latest.current.onCancel();
      } else trapTab(event, layer.dialog);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div ref={backdrop} className="ui-sheet-backdrop" onMouseDown={(e) => {
      if (e.target === e.currentTarget && topLayer() === layerRef.current && dismissible && !busy) onCancel();
    }}>
      <div ref={ref} className={className ? `ui-sheet ${className}` : "ui-sheet"} role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <h2 ref={heading} id={titleId} tabIndex={-1}>{title}</h2>
        <div className="ui-sheet-body">{children}</div>
        {footer ?? (
          <div className="ui-sheet-actions">
            <Button ref={cancelRef} variant="secondary" onClick={onCancel} disabled={busy || !dismissible}>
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
