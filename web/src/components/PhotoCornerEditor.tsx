import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useT } from "../i18n";
import { clampPt, dist, fitBox, isConvexQuad, type Quad } from "../pages/claimant/lib/scanGeometry";

export function CanvasView({ canvas, label, fill }: { canvas: HTMLCanvasElement; label: string; fill?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const t = ref.current;
    if (!t) return;
    t.width = canvas.width;
    t.height = canvas.height;
    t.getContext("2d")!.drawImage(canvas, 0, 0);
    return () => { t.width = t.height = 0; };
  }, [canvas]);
  const style: React.CSSProperties = fill
    ? { display: "block", width: "100%", height: "100%" }
    : { maxWidth: "100%", maxHeight: "100%", objectFit: "contain" };
  return <canvas ref={ref} aria-label={label} style={style} />;
}


const HANDLE_R = 22; // px on screen (finger-sized)

/** Four draggable corner handles over the photo. Coordinates are in view-canvas pixels. */
export function PhotoCornerEditor({ canvas, quad, label, onChange, className, disabled, outlineOnly }: {
  canvas: HTMLCanvasElement;
  quad: Quad;
  label: string;
  onChange: (quad: Quad) => void;
  className?: string;
  disabled?: boolean;
  outlineOnly?: boolean;
}) {
  const area = useRef<HTMLDivElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ width: 0, height: 0 });
  const drag = useRef<number | null>(null);
  const w = canvas.width;
  const h = canvas.height;

  const toView = (e: ReactPointerEvent): { x: number; y: number } => {
    const box = wrap.current!.getBoundingClientRect();
    return { x: ((e.clientX - box.left) / box.width) * w, y: ((e.clientY - box.top) / box.height) * h };
  };
  const onDown = (e: ReactPointerEvent) => {
    if (disabled) return;
    const p = toView(e);
    const box = wrap.current!.getBoundingClientRect();
    const tol = (HANDLE_R * 1.6 * w) / box.width;
    let best = -1;
    let bd = Infinity;
    quad.forEach((c, i) => {
      const d = dist(c, p);
      if (d < bd) (bd = d), (best = i);
    });
    if (best >= 0 && bd <= tol) {
      drag.current = best;
      (e.target as Element).setPointerCapture?.(e.pointerId);
      e.preventDefault();
    }
  };
  const onMove = (e: ReactPointerEvent) => {
    if (disabled || drag.current === null) return;
    const q = [...quad] as Quad;
    q[drag.current] = clampPt(toView(e), w, h);
    onChange(q);
  };
  const onUp = () => {
    drag.current = null;
  };
  const moveBy = (i: number, dx: number, dy: number) => {
    const q = [...quad] as Quad;
    q[i] = clampPt({ x: q[i].x + dx, y: q[i].y + dy }, w, h);
    onChange(q);
  };
  const t = useT();
  const names = [t("sc.c0"), t("sc.c1"), t("sc.c2"), t("sc.c3")];
  const step = Math.max(2, Math.round(Math.max(w, h) / 100));

  // Size the box from the space actually available so photo, overlay and pointer mapping share one w:h box
  // (CSS aspect-ratio + max-width with an explicit height stretched the overlay on narrow phones).
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const measure = () => setRoom({ width: el.clientWidth, height: Math.min(el.clientHeight, window.innerHeight * 0.7) });
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  const box = fitBox(room.width, room.height, w, h);

  return (
    <div ref={area} className={className} style={{ flex: 1, alignSelf: "stretch", minWidth: 0, minHeight: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
    <div
      ref={wrap}
      style={{ position: "relative", touchAction: "none", width: box.width, height: box.height, flex: "none" }}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
    >
      <CanvasView canvas={canvas} label={label} fill />
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }}>
        <polygon
          points={quad.map((c) => `${c.x},${c.y}`).join(" ")}
          fill={outlineOnly ? "none" : "rgba(80,160,255,0.15)"}
          stroke={isConvexQuad(quad) ? "#4da3ff" : "#ff5a5a"}
          strokeWidth={Math.max(2, w / 250)}
        />
        {quad.map((c, i) => (
          <circle key={i} cx={c.x} cy={c.y} r={Math.max(8, w / 40)} fill="rgba(255,255,255,0.85)" stroke="#4da3ff" strokeWidth={Math.max(2, w / 300)} />
        ))}
      </svg>
      {/* Keyboard / screen-reader access to the corners. */}
      {/* Hidden until reached with the keyboard, so on touch screens they never cover the bottom buttons. */}
      <div className="scan-corner-keys" style={{ position: "absolute", left: 0, top: 0, display: "flex", gap: "0.25rem", flexWrap: "wrap" }}>
        {quad.map((_, i) => (
          <button
            key={i}
            className="btn ghost"
            type="button"
            disabled={disabled}
            style={{ color: "#fff", padding: "0.1rem 0.4rem" }}
            aria-label={t("sc.cornerAria", { name: names[i] })}
            onKeyDown={(e) => {
              const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
              if (d) {
                e.preventDefault();
                moveBy(i, d[0], d[1]);
              }
            }}
          >
            {names[i]}
          </button>
        ))}
      </div>
    </div>
    </div>
  );
}
