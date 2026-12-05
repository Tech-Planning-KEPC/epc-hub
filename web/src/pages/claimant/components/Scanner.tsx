// In-page receipt scanner, phase 1 (design.md 8.1 영수증 스캔, Q40). Loaded lazily (ReceiptCard uses
// ScannerEntry). The direct attachment path remains available if the module cannot load.
// Used for both [영수증 스캔] (camera, `source: "camera"`) and photos picked from the album/files or dropped
// (`source: "file"`, one scanner per photo; 8.1 사진 (1.14)).
// Flow per page: a photo → corners found automatically on a small copy (falls back to
// the whole photo) → the corner editor is the default view (design Q55: no separate [모서리 조정] button), with
// [원래 사진 보기] [다시 찍기 | 다시 고르기] [다음 장 추가] (camera and album, up to the card's remaining slots,
// max 3) [완료]. [완료]/[다음 장 추가] crop the page with the current corners (the upload is the colour crop; the
// server makes the greyscale copy once, 6.11). All canvases are released on close.
//
// Phase 2 hook (실시간 미리 보기·자동 촬영, after real-device checks): a `LiveCapture` step would replace the
// camera <input> below with getUserMedia preview + per-frame detectCorners on low-res frames, and hand the
// captured high-res frame to `acceptPhoto` exactly like a picked file. Falls back to this phase-1 path on
// permission denial / no response / backgrounding / in-app browsers. Keep LIVE_SCAN_ENABLED false until then.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { trapTab } from "../../../ui/focus";
import { enclosingRectangle, fullQuad, isConvexQuad, type Quad } from "../lib/scanGeometry";
import { detectCorners, exportPage, loadSource, releaseSource, warpCanvas, type ScanSource } from "../lib/scanImage";
import { CanvasView, PhotoCornerEditor } from "../../../components/PhotoCornerEditor";
import { finishTiming, startTiming } from "../../../lib/performance";
import { useT, type MsgKey } from "../../../i18n";

export const LIVE_SCAN_ENABLED = false;

export interface ScannerProps {
  /** The first photo (taken by the card's [영수증 스캔] camera input, or picked/dropped). */
  initialFile: File;
  initialPreview?: string;
  receivedAt?: number;
  onInitialPreview?: () => void;
  /** camera: [다시 찍기] / [다음 장 추가] use the camera; file: [다시 고르기] picks another file. */
  source?: "camera" | "file";
  /** How many pages this receipt can still take (1-3). */
  maxPages: number;
  onDone: (files: File[]) => void;
  onClose: () => void;
}

type View = "adjust" | "original" | "cropped";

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
  const t = useT();
  const [cur, setCur] = useState<Current | null>(null);
  const [pages, setPages] = useState<File[]>([]);
  const [view, setView] = useState<View>("adjust");
  const [cropPreview, setCropPreview] = useState<HTMLCanvasElement | null>(null);
  const [busy, setBusy] = useState<MsgKey | null>("sc.reading");
  const [note, setNote] = useState<MsgKey | null>(null);
  const camRef = useRef<HTMLInputElement>(null);
  const curRef = useRef<Current | null>(null);
  const closed = useRef(false);
  const generation = useRef(0);
  const activeUrl = useRef<string | null>(null);
  const [photoPreview, setPhotoPreview] = useState<{ url: string; receivedAt: number; initial: boolean } | null>(null);

  useEffect(() => () => {
    if (cropPreview) cropPreview.width = cropPreview.height = 0;
  }, [cropPreview]);

  function toggleCropPreview() {
    if (view === "cropped") {
      setCropPreview(null);
      setView("adjust");
      return;
    }
    if (!cur) return;
    try {
      setCropPreview(warpCanvas(cur.src.view, cur.quad, { short: 1000, long: 1000 }));
      setNote((previous) => previous === "sc.previewFailed" ? null : previous);
      setView("cropped");
    } catch {
      setNote("sc.previewFailed");
    }
  }

  function freePreview() {
    if (activeUrl.current) URL.revokeObjectURL(activeUrl.current);
    activeUrl.current = null;
  }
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
      generation.current++;
      freePreview();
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
  async function acceptPhoto(file: File, before: File[] = pages, initial = false, receivedAt = startTiming()) {
    const current = ++generation.current;
    const isCurrent = () => !closed.current && current === generation.current;
    freePreview();
    const url = initial && p.initialPreview ? p.initialPreview : URL.createObjectURL(file);
    if (url !== p.initialPreview) activeUrl.current = url;
    setPhotoPreview({ url, receivedAt, initial });
    setCropPreview(null);
    setBusy("sc.corners");
    setNote(null);
    let src: ScanSource | null = null;
    try {
      // Let the first preview and processing message paint before the potentially heavy canvas preparation.
      await new Promise<void>((resolve) => {
        let frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(() => {
            window.clearTimeout(timeout);
            resolve();
          });
        });
        // Some browsers suspend animation frames when a native photo picker dismisses.
        const timeout = window.setTimeout(() => {
          cancelAnimationFrame(frame);
          resolve();
        }, 150);
      });
      if (!isCurrent()) return;
      const decode = startTiming();
      src = await loadSource(file).finally(() => finishTiming("photo-decode", decode));
      if (!isCurrent()) return;
      const detect = startTiming();
      const found = detectCorners(src);
      finishTiming("photo-corners", detect);
      setCurrent({ src, quad: found ? enclosingRectangle(found) : fullQuad(src.view.width, src.view.height), detected: !!found, file });
      src = null; // canvas ownership transferred to curRef
      setView("adjust");
      setNote(found ? null : "sc.noCorners");
    } catch {
      // The browser cannot decode it here (e.g. HEIC): the normal attachment path explains which types can be uploaded.
      if (isCurrent()) p.onDone([...before, file]);
    } finally {
      releaseSource(src);
      if (isCurrent()) {
        freePreview();
        setPhotoPreview(null);
        setBusy(null);
      }
    }
  }

  useEffect(() => {
    void acceptPhoto(p.initialFile, [], true, p.receivedAt);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function finishCurrent(): Promise<File[]> {
    const c = curRef.current;
    if (!c) return pages;
    setBusy("sc.cropping");
    let file: File;
    const start = startTiming();
    try {
      file = await exportPage(c.src, c.quad, pages.length + 1);
    } catch {
      file = c.file; // could not crop: keep the original photo
    } finally {
      finishTiming("photo-export", start);
    }
    if (closed.current) return pages;
    const next = [...pages, file];
    setPages(next);
    setCurrent(null);
    setCropPreview(null);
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
    const receivedAt = startTiming();
    const before = afterPick.current === "next" ? await finishCurrent() : pages;
    if (!closed.current) await acceptPhoto(f, before, false, receivedAt);
  }

  async function done() {
    const files = await finishCurrent();
    if (!closed.current) p.onDone(files);
  }

  const camera = (p.source ?? "camera") === "camera";
  const canAddPage = pages.length + 1 < p.maxPages;
  const cornersOk = !!cur && isConvexQuad(cur.quad);

  return createPortal(
    <div ref={dialogRef} style={overlay} role="dialog" aria-modal="true" aria-label={t("rc.scan")}>
      <div style={{ ...bar, justifyContent: "space-between", background: "transparent" }}>
        <strong ref={topRef} tabIndex={-1}>{t("rc.scan")}{p.maxPages > 1 ? ` ${t("sc.pages", { n: pages.length + (cur ? 1 : 0), max: p.maxPages })}` : ""}</strong>
        <button className="btn ghost" style={{ color: "#fff" }} onClick={p.onClose}>
          {t("kit.close")}
        </button>
      </div>
      {camera && <p style={{ margin: "0 0.75rem", fontSize: "0.9rem" }}>{t("sc.tip")}</p>}
      {note && view !== "cropped" && <p style={{ margin: "0.25rem 0.75rem", color: "#ffd479", fontSize: "0.9rem" }}>{t(note)}</p>}

      <div style={stage}>
        {busy && (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", width: "100%", height: "100%" }}>
            <p role="status">{t(busy)}</p>
            {photoPreview && <img src={photoPreview.url} alt={t("sc.original")} style={{ minHeight: 0, maxWidth: "100%", maxHeight: "85%", objectFit: "contain" }} onLoad={() => photoPreview.initial ? p.onInitialPreview?.() : finishTiming("photo-preview", photoPreview.receivedAt)} />}
          </div>
        )}
        {!busy && view === "cropped" && cropPreview && (
          <CanvasView canvas={cropPreview} label={t("sc.croppedPhoto")} fill />
        )}
        {!busy && cur && view === "original" && <CanvasView canvas={cur.src.view} label={t("sc.original")} />}
        {!busy && cur && view === "adjust" && (
          <PhotoCornerEditor
            canvas={cur.src.view}
            quad={cur.quad}
            label={t("sc.original")}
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
            {view !== "cropped" && (
              <button className="btn" onClick={() => setView(view === "original" ? "adjust" : "original")}>
                {view === "original" ? t("sc.showCorners") : t("sc.showOriginal")}
              </button>
            )}
            {view !== "original" && (
              <button className="btn" disabled={!cornersOk} onClick={toggleCropPreview}>
                {view === "cropped" ? t("sc.restorePhoto") : t("sc.showCrop")}
              </button>
            )}
            <button className="btn" onClick={() => takePhoto("replace")}>{camera ? t("sc.retake") : t("sc.repick")}</button>
            {canAddPage && (
              <button className="btn" disabled={!cornersOk} onClick={() => takePhoto("next")}>{t("sc.nextPage")}</button>
            )}
            <button className="btn primary" disabled={!cornersOk} onClick={() => void done()}>{t("sc.done")}</button>
          </>
        )}
        {!cur && !busy && (
          <>
            <button className="btn" onClick={() => takePhoto("replace")}>{camera ? t("sc.retake") : t("sc.repick")}</button>
            {pages.length > 0 && (
              <button className="btn primary" onClick={() => p.onDone(pages)}>{t("sc.done")}</button>
            )}
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
