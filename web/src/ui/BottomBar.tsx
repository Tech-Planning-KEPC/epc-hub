// Bottom action bar (design 8.3.3 BottomBar). Put it ONCE at the end of the screen content:
//   <BottomBar summary={<>영수증 2개 · <strong>$45.74</strong></>}>
//     <Button variant="primary" onClick={next}>확인 화면으로</Button>
//   </BottomBar>
// Phones: fixed to the bottom (above the staff tab bar, with safe area) and a spacer of the same height keeps
// content visible. While the keyboard is open (useKeyboardOpen) or on >= 640px it is NOT fixed: the very same
// element stays at the content end. Because it is one element that only changes position, the primary button
// exists exactly once in the DOM and keeps focus across the switch — never render a second copy elsewhere.
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useIsPhone, useKeyboardOpen } from "./hooks";

interface BottomBarProps {
  /** Left side summary (secondary text; wrap key numbers in <strong>). */
  summary?: ReactNode;
  /** Buttons; the primary one goes last (right). */
  children: ReactNode;
  /** Never fix, even on phones (e.g. a screen with two bars). */
  inline?: boolean;
  className?: string;
}

export function BottomBar({ summary, children, inline, className }: BottomBarProps) {
  const isPhone = useIsPhone();
  const keyboardOpen = useKeyboardOpen();
  const fixed = isPhone && !keyboardOpen && !inline;
  const ref = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!fixed || !el) {
      setHeight(0);
      return;
    }
    const root = document.documentElement;
    const apply = () => {
      const h = el.getBoundingClientRect().height;
      setHeight(h);
      root.style.setProperty("--ui-bottombar-h", `${Math.round(h)}px`); // lets Toast sit above the bar
    };
    apply();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(apply) : null;
    ro?.observe(el);
    return () => {
      ro?.disconnect();
      root.style.removeProperty("--ui-bottombar-h");
    };
  }, [fixed]);

  const cls = ["ui-bottombar", fixed ? "is-fixed" : "", className ?? ""].filter(Boolean).join(" ");
  return (
    <>
      <div ref={ref} className={cls}>
        {summary ? <div className="ui-bottombar-summary">{summary}</div> : null}
        <div className="ui-bottombar-actions">{children}</div>
      </div>
      {/* Spacer: content bottom padding = bar height (incl. safe area) while the bar is fixed. Computed size. */}
      {fixed ? <div aria-hidden="true" style={{ height }} /> : null}
    </>
  );
}
