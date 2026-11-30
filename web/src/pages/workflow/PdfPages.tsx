// PDF receipt → page images for the print view (design 12.1 "PDF 영수증은 각 페이지를 이미지로 바꿔 넣는다").
// pdfjs-dist is loaded on demand (print page only). Each page is drawn on a canvas and kept as a JPEG data URL so
// the browser print engine sees plain <img> elements. If anything fails, a link to open the PDF is shown instead.
import { useEffect, useState } from "react";

/** Rendered width in CSS pixels × device scale; ~200 dpi across a Letter page is plenty for receipts. */
const TARGET_WIDTH_PX = 1600;
/** Upload limit is 20 pages per PDF (design "PDF는 20쪽까지"); never render more than that. */
const MAX_PAGES = 20;

type PdfJs = typeof import("pdfjs-dist");
let pdfjsPromise: Promise<PdfJs> | null = null;

function loadPdfJs(): Promise<PdfJs> {
  if (!pdfjsPromise) {
    pdfjsPromise = Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url")]).then(
      ([lib, worker]) => {
        lib.GlobalWorkerOptions.workerSrc = (worker as { default: string }).default;
        return lib;
      },
    );
    pdfjsPromise.catch(() => (pdfjsPromise = null));
  }
  return pdfjsPromise;
}

/** Render every page of the PDF at `url` to JPEG data URLs. */
export async function renderPdfPages(url: string, signal?: { cancelled: boolean }): Promise<string[]> {
  const pdfjs = await loadPdfJs();
  const task = pdfjs.getDocument({ url });
  const pdf = await task.promise;
  try {
    const out: string[] = [];
    const n = Math.min(pdf.numPages, MAX_PAGES);
    for (let i = 1; i <= n; i++) {
      if (signal?.cancelled) break;
      const page = await pdf.getPage(i);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: TARGET_WIDTH_PX / base.width });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await page.render({ canvas, viewport }).promise;
      out.push(canvas.toDataURL("image/jpeg", 0.85));
      page.cleanup();
      canvas.width = canvas.height = 0;
    }
    return out;
  } finally {
    void task.destroy(); // also destroys the document and its worker transport
  }
}

/**
 * Page images of one PDF receipt. Calls `onSettled` once the pages are rendered (or rendering failed and
 * the fallback link is shown), so the print button can wait for it.
 */
export function PdfPages({ url, alt, onSettled }: { url: string; alt: string; onSettled: () => void }) {
  const [pages, setPages] = useState<string[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const signal = { cancelled: false };
    setPages(null);
    setFailed(false);
    renderPdfPages(url, signal)
      .then((p) => {
        if (signal.cancelled) return;
        if (!p.length) throw new Error("no pages");
        setPages(p);
      })
      .catch(() => !signal.cancelled && setFailed(true));
    return () => {
      signal.cancelled = true;
    };
  }, [url]);

  useEffect(() => {
    if (pages || failed) onSettled();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pages, failed]);

  if (failed) {
    return (
      <p>
        PDF 영수증을 이미지로 바꾸지 못했습니다. 따로 열어 인쇄해 주세요.{" "}
        <a href={url} target="_blank" rel="noreferrer noopener">PDF 열기</a>
      </p>
    );
  }
  if (!pages) return <p>PDF 영수증을 준비하는 중…</p>;
  return (
    <>
      {pages.map((src, i) => (
        <div className={i > 0 ? "pr-pdf-page pr-pdf-next" : "pr-pdf-page"} key={i}>
          {pages.length > 1 && <div className="pr-pdf-pageno">PDF {i + 1}/{pages.length}쪽</div>}
          <img src={src} alt={`${alt} PDF ${i + 1}쪽`} />
        </div>
      ))}
    </>
  );
}
