// In-page receipt scanner, phase 1 (design.md 8.1 영수증 스캔, Q40). Loaded lazily (ReceiptCard uses
// React.lazy), so the detection/warp code is only downloaded when someone scans.
// Used for both [영수증 스캔] (camera, `source: "camera"`) and photos picked from the album/files or dropped
// (`source: "file"`, one scanner per photo; 8.1 사진 (1.14)).
// Flow per page: a photo → corners found automatically on a small copy (falls back to
// the whole photo) → perspective-corrected crop shown as a greyscale preview (display only; the upload is the
// colour crop and the server processes it once, 6.11) → [모서리 조정] [원래 사진 보기] [다시 찍기]
// [다음 장 추가] (up to the card's remaining slots, max 3) [완료]. All canvases are released on close.
//
// Phase 2 hook (실시간 미리 보기·자동 촬영, after real-device checks): a `LiveCapture` step would replace the
// camera <input> below with getUserMedia preview + per-frame detectCorners on low-res frames, and hand the
// captured high-res frame to `acceptPhoto` exactly like a picked file. Falls back to this phase-1 path on
// permission denial / no response / backgrounding / in-app browsers. Keep LIVE_SCAN_ENABLED false until then.
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { trapTab } from "../../../ui/focus";
import { dist, clampPt, fitBox, fullQuad, isConvexQuad, type Quad } from "../lib/scanGeometry";
import { detectCorners, drawGrayPreview, exportPage, loadSource, releaseSource, warpCanvas, type ScanSource } from "../lib/scanImage";
import { releaseCanvas } from "../lib/images";

export const LIVE_SCAN_ENABLED = false;

export interface ScannerProps {
  /** The first photo (taken by the card's [영수증 스캔] camera input, or picked/dropped). */
  initialFile: File;
  /** camera: [다시 찍기] / [다음 장 추가] use the camera; file: [다시 고르기] picks another file. */
  source?: "camera" | "file";
  /** How many pages this receipt can still take (1-3). */
  maxPages: number;
  onDone: (files: File[]) => void;
  onClose: () => void;
}

type View = "result" | "adjust" | "original";

interface Current {
  src: ScanSource;
  quad: Quad;
  detected: boolean;
  /** The photo as taken, used when the scan cannot be processed. */
  file: File;
}

const overlay: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  background: "#111",
  zIndex: 1000,
  display: "flex",
  flexDirection: "column",
  color: "#fff",
};
const stage: React.CSSProperties = { flex: 1, minHeight: 0, display: "flex", alignItems: "center", justifyContent: "center", padding: "0.5rem" };
const bar: React.CSSProperties = { display: "flex", flexWrap: "wrap", gap: "0.5rem", padding: "0.75rem", justifyContent: "center", background: "#111" };

export default function Scanner(p: ScannerProps) {
  const [cur, setCur] = useState<Current | null>(null);
  const [pages, setPages] = useState<File[]>([]);
  const [view, setView] = useState<View>("result");
  const [busy, setBusy] = useState<string | null>("사진을 읽는 중…");
  const [note, setNote] = useState<string | null>(null);
  const camRef = useRef<HTMLInputElement>(null);
  const curRef = useRef<Current | null>(null);
  const closed = useRef(false);
  const afterPick = useRef<"replace" | "next">("replace");
  const dialogRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLElement>(null);

  // 8.3.0: on open, the page behind becomes inert and the focus moves to the top of the scanner; on close both are
  // undone and the focus goes back to where it was (the tile that opened it, when still there).
  useLayoutEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const app = document.getElementById("root");
    const wasInert = app?.inert ?? false;
    if (app) app.inert = true;
    topRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (dialogRef.current) trapTab(e, dialogRef.current);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (app) app.inert = wasInert;
      requestAnimationFrame(() => {
        if (opener?.isConnected && !opener.closest("[inert]")) opener.focus();
      });
    };
  }, []);

  // Release every canvas when the scanner closes.
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      releaseSource(curRef.current?.src);
      curRef.current = null;
    };
  }, []);

  const setCurrent = (c: Current | null) => {
    if (curRef.current && curRef.current.src !== c?.src) releaseSource(curRef.current.src);
    curRef.current = c;
    setCur(c);
  };

  /** `before`: the pages finished so far (passed in, since finishCurrent's setPages is not visible in this closure). */
  async function acceptPhoto(file: File, before: File[] = pages) {
    setBusy("영수증 모서리를 찾는 중…");
    setNote(null);
    try {
      const src = await loadSource(file);
      if (closed.current) return releaseSource(src);
      const found = detectCorners(src);
      setCurrent({ src, quad: found ?? fullQuad(src.view.width, src.view.height), detected: !!found, file });
      setView("result");
      if (!found) setNote("모서리를 찾지 못했습니다. [모서리 조정]으로 맞춰 주세요.");
    } catch {
      // The browser cannot decode it here (e.g. HEIC): use the photo as it is; the normal upload path explains.
      if (!closed.current) p.onDone([...before, file]);
    } finally {
      if (!closed.current) setBusy(null);
    }
  }

  useEffect(() => {
    void acceptPhoto(p.initialFile);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function finishCurrent(): Promise<File[]> {
    const c = curRef.current;
    if (!c) return pages;
    setBusy("자르는 중…");
    let file: File;
    try {
      file = await exportPage(c.src, c.quad, pages.length + 1);
    } catch {
      file = c.file; // could not crop: keep the original photo
    }
    const next = [...pages, file];
    setPages(next);
    setCurrent(null);
    setBusy(null);
    return next;
  }

  const takePhoto = (mode: "replace" | "next") => {
    afterPick.current = mode;
    camRef.current?.click();
  };

  async function onPicked(list: FileList | null) {
    const f = list?.[0];
    if (!f) return;
    const before = afterPick.current === "next" ? await finishCurrent() : pages;
    await acceptPhoto(f, before);
  }

  async function done() {
    const files = await finishCurrent();
    p.onDone(files);
  }

  const camera = (p.source ?? "camera") === "camera";
  const canAddPage = camera && pages.length + 1 < p.maxPages;

  return createPortal(
    <div ref={dialogRef} style={overlay} role="dialog" aria-modal="true" aria-label="영수증 스캔">
      <div style={{ ...bar, justifyContent: "space-between", background: "transparent" }}>
        <strong ref={topRef} tabIndex={-1}>영수증 스캔{p.maxPages > 1 ? ` (${pages.length + (cur ? 1 : 0)}/${p.maxPages}장)` : ""}</strong>
        <button className="btn ghost" style={{ color: "#fff" }} onClick={p.onClose}>
          닫기
        </button>
      </div>
      {camera && <p style={{ margin: "0 0.75rem", fontSize: "0.9rem" }}>어두운 바탕 위에 펴 놓고 찍어 주세요.</p>}
      {note && <p style={{ margin: "0.25rem 0.75rem", color: "#ffd479", fontSize: "0.9rem" }}>{note}</p>}

      <div style={stage}>
        {busy && <p aria-live="polite">{busy}</p>}
        {!busy && cur && view === "result" && <ResultPreview cur={cur} />}
        {!busy && cur && view === "original" && <CanvasView canvas={cur.src.view} label="원래 사진" />}
        {!busy && cur && view === "adjust" && (
          <CornerEditor
            cur={cur}
            onChange={(quad) => {
              const c = { ...cur, quad };
              curRef.current = c;
              setCur(c);
            }}
          />
        )}
      </div>

      <input
        ref={camRef}
        type="file"
        accept="image/*"
        capture={camera ? "environment" : undefined}
        hidden
        onChange={(e) => {
          void onPicked(e.target.files);
          e.target.value = "";
        }}
      />
      <div style={bar}>
        {cur && !busy && (
          <>
            {view === "adjust" ? (
              <>
                <button className="btn" onClick={() => setCurrent({ ...cur, quad: fullQuad(cur.src.view.width, cur.src.view.height) })}>
                  사진 전체
                </button>
                <button className="btn primary" disabled={!isConvexQuad(cur.quad)} onClick={() => setView("result")}>
                  적용
                </button>
              </>
            ) : (
              <>
                <button className="btn" onClick={() => setView("adjust")}>모서리 조정</button>
                <button className="btn" onClick={() => setView(view === "original" ? "result" : "original")}>
                  {view === "original" ? "자른 사진 보기" : "원래 사진 보기"}
                </button>
                <button className="btn" onClick={() => takePhoto("replace")}>{camera ? "다시 찍기" : "다시 고르기"}</button>
                {canAddPage && (
                  <button className="btn" onClick={() => takePhoto("next")}>다음 장 추가</button>
                )}
                <button className="btn primary" onClick={() => void done()}>완료</button>
              </>
            )}
          </>
        )}
        {!cur && !busy && (
          <>
            <button className="btn" onClick={() => takePhoto("replace")}>{camera ? "다시 찍기" : "다시 고르기"}</button>
            {pages.length > 0 && (
              <button className="btn primary" onClick={() => p.onDone(pages)}>완료</button>
            )}
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}

/** Shows a canvas (copied into a display canvas so the source is never resized by layout). */
function CanvasView({ canvas, label, fill }: { canvas: HTMLCanvasElement; label: string; fill?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const t = ref.current;
    if (!t) return;
    t.width = canvas.width;
    t.height = canvas.height;
    t.getContext("2d")!.drawImage(canvas, 0, 0);
    return () => releaseCanvas(t);
  }, [canvas]);
  const style: React.CSSProperties = fill
    ? { display: "block", width: "100%", height: "100%" }
    : { maxWidth: "100%", maxHeight: "100%", objectFit: "contain" };
  return <canvas ref={ref} aria-label={label} style={style} />;
}

/** The perspective-corrected crop as a greyscale-processing preview (display only, 6.11). */
function ResultPreview({ cur }: { cur: Current }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const t = ref.current;
    if (!t) return;
    const warped = warpCanvas(cur.src.view, cur.quad, { short: 1000, long: 1600 });
    try {
      drawGrayPreview(warped, t);
    } finally {
      releaseCanvas(warped);
    }
    return () => releaseCanvas(t);
  }, [cur.src, cur.quad]);
  return (
    <figure style={{ margin: 0, maxHeight: "100%", display: "flex", flexDirection: "column", alignItems: "center" }}>
      <canvas ref={ref} aria-label="자른 영수증 (흑백 보관 미리 보기)" style={{ maxWidth: "100%", maxHeight: "60vh", background: "#fff" }} />
    </figure>
  );
}

const HANDLE_R = 22; // px on screen (finger-sized)

/** Four draggable corner handles over the photo. Coordinates are in view-canvas pixels. */
function CornerEditor({ cur, onChange }: { cur: Current; onChange: (q: Quad) => void }) {
  const area = useRef<HTMLDivElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ width: 0, height: 0 });
  const drag = useRef<number | null>(null);
  const w = cur.src.view.width;
  const h = cur.src.view.height;

  const toView = (e: ReactPointerEvent): { x: number; y: number } => {
    const box = wrap.current!.getBoundingClientRect();
    return { x: ((e.clientX - box.left) / box.width) * w, y: ((e.clientY - box.top) / box.height) * h };
  };
  const onDown = (e: ReactPointerEvent) => {
    const p = toView(e);
    const box = wrap.current!.getBoundingClientRect();
    const tol = (HANDLE_R * 1.6 * w) / box.width;
    let best = -1;
    let bd = Infinity;
    cur.quad.forEach((c, i) => {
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
    if (drag.current === null) return;
    const q = [...cur.quad] as Quad;
    q[drag.current] = clampPt(toView(e), w, h);
    onChange(q);
  };
  const onUp = () => {
    drag.current = null;
  };
  const moveBy = (i: number, dx: number, dy: number) => {
    const q = [...cur.quad] as Quad;
    q[i] = clampPt({ x: q[i].x + dx, y: q[i].y + dy }, w, h);
    onChange(q);
  };
  const names = ["왼쪽 위", "오른쪽 위", "오른쪽 아래", "왼쪽 아래"];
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
    <div ref={area} style={{ flex: 1, alignSelf: "stretch", minWidth: 0, minHeight: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
    <div
      ref={wrap}
      style={{ position: "relative", touchAction: "none", width: box.width, height: box.height, flex: "none" }}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
    >
      <CanvasView canvas={cur.src.view} label="원래 사진" fill />
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }}>
        <polygon
          points={cur.quad.map((c) => `${c.x},${c.y}`).join(" ")}
          fill="rgba(80,160,255,0.15)"
          stroke={isConvexQuad(cur.quad) ? "#4da3ff" : "#ff5a5a"}
          strokeWidth={Math.max(2, w / 250)}
        />
        {cur.quad.map((c, i) => (
          <circle key={i} cx={c.x} cy={c.y} r={Math.max(8, w / 40)} fill="rgba(255,255,255,0.85)" stroke="#4da3ff" strokeWidth={Math.max(2, w / 300)} />
        ))}
      </svg>
      {/* Keyboard / screen-reader access to the corners. */}
      <div style={{ position: "absolute", left: 0, bottom: "-2.5rem", display: "flex", gap: "0.25rem", flexWrap: "wrap" }}>
        {cur.quad.map((_, i) => (
          <button
            key={i}
            className="btn ghost"
            style={{ color: "#fff", padding: "0.1rem 0.4rem" }}
            aria-label={`${names[i]} 모서리 (화살표 키로 옮기기)`}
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
