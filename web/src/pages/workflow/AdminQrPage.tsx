// /admin/qr — claim-entry QR code (design 8.1 진입: 주보·게시판용 QR, 8.2 관리자 화면 'QR 코드').
// Encodes the app base URL + /claim/new. Download as PNG or print the sheet.
import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { PATHS } from "@shared/urls";
import { StaffLayout } from "../../components/StaffLayout";
import { PageTitle } from "../../ui";

export function claimEntryUrl(base: string): string {
  return `${base.trim().replace(/\/+$/, "")}${PATHS.claimNew}`;
}

export default function AdminQrPage() {
  const [base, setBase] = useState(() => window.location.origin);
  const [title, setTitle] = useState("지출 청구서 작성");
  const [png, setPng] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const url = claimEntryUrl(base);
  const validBase = /^https?:\/\/[^\s/]+/.test(base.trim());

  useEffect(() => {
    if (!validBase) {
      setPng(null);
      return;
    }
    let live = true;
    QRCode.toDataURL(url, { errorCorrectionLevel: "M", margin: 2, width: 1024 })
      .then((d) => {
        if (!live) return;
        setPng(d);
        setErr(null);
      })
      .catch(() => {
        if (live) setErr("QR 코드를 만들지 못했습니다.");
      });
    return () => {
      live = false;
    };
  }, [url, validBase]);

  return (
    <StaffLayout allow={["admin"]}>
      <main className="page">
        <div className="no-print">
          <PageTitle>청구서 작성 QR 코드</PageTitle>
          <p className="muted">주보나 게시판에 붙일 QR 코드입니다. 휴대폰 카메라로 찍으면 지출 청구서 작성 화면이 열립니다.</p>
          <div className="field" style={{ maxWidth: 480 }}>
            <label htmlFor="wf-qr-base">앱 주소</label>
            <input id="wf-qr-base" value={base} onChange={(e) => setBase(e.target.value)} inputMode="url" />
            {!validBase && <span className="error">https:// 로 시작하는 주소를 넣어 주세요.</span>}
          </div>
          <div className="field" style={{ maxWidth: 480 }}>
            <label htmlFor="wf-qr-title">인쇄할 제목</label>
            <input id="wf-qr-title" value={title} maxLength={40} onChange={(e) => setTitle(e.target.value)} />
          </div>
          {err && <p className="error">{err}</p>}
          <div className="row" style={{ gap: "0.5rem", margin: "0.75rem 0" }}>
            {png && (
              <a className="btn primary" href={png} download="claim-qr.png">PNG 내려받기</a>
            )}
            <button className="btn" disabled={!png} onClick={() => window.print()}>인쇄</button>
          </div>
        </div>
        {png && (
          <div className="wf-qr-sheet">
            <h2>{title}</h2>
            <img src={png} alt={`QR 코드: ${url}`} />
            <p className="wf-qr-url">{url}</p>
          </div>
        )}
      </main>
    </StaffLayout>
  );
}
