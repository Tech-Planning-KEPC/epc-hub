// /app/claims/:claimId/print — paper-form layout (ERR-V2, design 12.1) with receipts on following pages.
// Staff proof images use the approval history permission; claimant addresses only for finance/admin (10.2).
// Receipt URLs are issued fresh when printing so an expired screen URL never breaks the printout.
// PDF receipts are rendered page by page to images with pdfjs-dist (PdfPages), with a link as fallback.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Link, useParams } from "react-router-dom";
import { doc, getDoc } from "firebase/firestore";
import { PATHS } from "@shared/urls";
import { StaffLayout } from "../../components/StaffLayout";
import { useSession } from "../../lib/session";
import { call } from "../../lib/api";
import { firestore } from "../../lib/firebaseFirestore";
import { fetchReceiptUrl, type ReceiptUrl } from "./receipts";
import { PdfPages } from "./PdfPages";
import { useClaim } from "./useClaims";
import { fmtAddress } from "./ClaimDetail";
import { approvalLine, fmtDate, formatCents, type WorkflowClaim } from "./format";
import { CHURCH_NAME, fitScale } from "../../ui";
import { PrintApprovalProof, usePrintProof } from "../signatures/ApprovalProof";
import "./print.css";

interface Contact {
  claimantPhone: string | null;
  claimantAddress: any;
  payeeAddress: any;
  effectiveAddress: any;
}
interface PaymentInfo {
  checkNumber: string;
  issuedDate: string;
  deposited: { at: { toMillis(): number } } | null;
  status: string;
}

export default function PrintPage() {
  const { claimId } = useParams();
  const { account, user } = useSession();
  const { claim, state } = useClaim(claimId);
  return (
    <StaffLayout>
      {state === "ok" && claim && account ? (
        <PrintSheet key={`${claim.id}:${claim.round}:${claim.restoreNo}:${user?.uid}`}
          claim={claim} staffAll={account.accountType === "finance" || account.accountType === "admin"} />
      ) : (
        <main className="page">{state === "loading" ? "불러오는 중…" : "청구서를 볼 수 없습니다."}</main>
      )}
    </StaffLayout>
  );
}

/** Letter width at 96dpi; the same value as the --print-sheet-width token. */
const LETTER_PX = 816;

/**
 * Screen preview of the Letter sheet (8.3.6 rule 6): when the preview box is narrower than Letter, the sheet is
 * drawn at Letter width and scaled to the box (origin top left) and the box takes the scaled height. "zoomed"
 * shows it at 100% with horizontal scrolling. Printing ignores all of this (the classes only act on screen).
 */
function usePreviewScale() {
  const box = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const [boxWidth, setBoxWidth] = useState(0);
  const [sheetHeight, setSheetHeight] = useState(0);
  useLayoutEffect(() => {
    const b = box.current;
    const s = sheet.current;
    if (!b || !s) return;
    const measure = () => {
      setBoxWidth(b.clientWidth);
      setSheetHeight(s.offsetHeight); // layout height, not affected by the transform
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(b);
    ro.observe(s);
    return () => ro.disconnect();
  }, []);
  const scale = fitScale(boxWidth, LETTER_PX);
  return { box, sheet, narrow: scale < 1, scale, scaledHeight: Math.ceil(sheetHeight * scale) };
}

function PrintSheet({ claim, staffAll }: { claim: WorkflowClaim; staffAll: boolean }) {
  const [contact, setContact] = useState<Contact | null>(null);
  const [payment, setPayment] = useState<PaymentInfo | null>(null);
  const [urls, setUrls] = useState<Record<string, ReceiptUrl | "error">>({});
  const [loaded, setLoaded] = useState<Record<string, string>>({});
  const [printWhenReady, setPrintWhenReady] = useState(false);
  const [proofRefresh, setProofRefresh] = useState(0);
  const [zoomed, setZoomed] = useState(false);
  const preview = usePreviewScale();
  const target = { claimId: claim.id, round: claim.round, restoreNo: claim.restoreNo ?? 0 };
  const deptProof = usePrintProof({ ...target, stage: "dept" }, !!claim.approvals?.dept?.signatureEvidence, proofRefresh);
  const chairProof = usePrintProof({ ...target, stage: "chair" }, !!claim.approvals?.chair?.signatureEvidence, proofRefresh);
  const files = useMemo(
    () => claim.entries.flatMap((e, i) => (e.fileIds ?? []).map((f, k) => ({ fileId: f, receiptNo: i + 1, page: k + 1, entry: e }))),
    [claim.entries],
  );

  useEffect(() => {
    if (!staffAll) return;
    call<Contact>("getClaimContact", { claimId: claim.id }).then(setContact).catch(() => setContact(null));
    if (claim.paymentId) {
      getDoc(doc(firestore, "payments", claim.paymentId))
        .then((s) => setPayment(s.exists() ? (s.data() as PaymentInfo) : null))
        .catch(() => setPayment(null));
    }
  }, [claim.id, claim.paymentId, staffAll]);

  async function loadUrls() {
    setUrls({});
    await Promise.all(
      files.map((f) =>
        fetchReceiptUrl(claim.id, claim.round, f.fileId)
          .then((u) => setUrls((m) => ({ ...m, [f.fileId]: u })))
          .catch(() => setUrls((m) => ({ ...m, [f.fileId]: "error" }))),
      ),
    );
  }
  useEffect(() => {
    void loadUrls();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [claim.id, claim.round]);

  // Ready when every file has a fresh URL and every image finished loading / every PDF finished rendering
  // (or fell back to its link). Errors need no load.
  const ready = !deptProof.loading && !chairProof.loading && files.every((f) => {
    const u = urls[f.fileId];
    return !!u && (u === "error" || loaded[f.fileId] === u.url);
  });
  useEffect(() => {
    if (printWhenReady && ready) {
      setPrintWhenReady(false);
      setTimeout(() => window.print(), 50);
    }
  }, [printWhenReady, ready]);
  const startPrint = async () => {
    setPrintWhenReady(true);
    setProofRefresh((current) => current + 1);
    await loadUrls(); // fresh 5-minute URLs at print time (12.1)
  };

  const c = claim;
  const hidden = "재정부 확인";
  const claimantAddr = c.claimant.delivery === "mail" ? (staffAll ? fmtAddress(contact?.claimantAddress) || "" : hidden) : "교회에서 수령";
  const payeeAddr = c.payee ? (staffAll ? fmtAddress(contact?.payeeAddress) : hidden) : "";
  const phone = staffAll ? contact?.claimantPhone ?? "" : hidden;
  const rows = c.entries.flatMap((e, i) =>
    e.allocations.map((a, k) => ({ key: `${e.receiptId}-${k}`, e, i, a, k })),
  );

  return (
    <main className="page">
      <div className="pr-toolbar row no-print">
        <Link className="btn ghost" to={PATHS.approverClaim(c.id)}>← 청구서로</Link>
        <span className="spacer" />
        {preview.narrow && (
          <button className="btn" aria-pressed={zoomed} onClick={() => setZoomed((z) => !z)}>
            {zoomed ? "화면에 맞추기" : "크게 보기"}
          </button>
        )}
        <button className="btn primary" onClick={() => void startPrint()} disabled={printWhenReady}>
          {printWhenReady ? "영수증·승인 자료 준비 중…" : "인쇄"}
        </button>
      </div>
      <div
        ref={preview.box}
        className={`pr-preview${preview.narrow ? (zoomed ? " is-zoomed" : " is-scaled") : ""}`}
        style={
          preview.narrow && !zoomed
            ? ({ "--pr-scale": String(preview.scale), "--pr-preview-h": `${preview.scaledHeight}px` } as CSSProperties)
            : undefined
        }
      >
      <div className="pr-sheet" ref={preview.sheet}>
        <div className="pr-formno">임마누엘장로교회 Form ERR-V2 · 전자 결재본 · {c.claimNo}{c.round > 1 ? ` (${c.round}회차)` : ""}</div>
        {/* 12.1 / 8.0: logo at the left of the title row (0.45in <img>, not a CSS background); the row stays as tall
            as the title so the first page does not shift. */}
        <div className="pr-head">
          <img className="pr-logo" src="/brand/church-logo.png" alt={CHURCH_NAME} />
          <h1>지출 청구서 <small>Expense Reimbursement Report</small></h1>
        </div>
        <table>
          <thead>
            <tr>
              <th>위원회<small>Committee</small></th>
              <th>부서<small>Dept.</small></th>
              <th>항목코드<small>Item Code</small></th>
              <th>사용 내역<small>Descriptions</small></th>
              <th>금액<small>Amount($)</small></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, idx) => (
              <tr key={r.key}>
                {idx === 0 && (
                  <td rowSpan={rows.length + 1} style={{ width: "19%" }}>
                    ☑ {c.committeeCode}. {c.committeeName}
                  </td>
                )}
                {idx === 0 && (
                  <td rowSpan={rows.length + 1} style={{ width: "13%" }}>
                    {c.departmentCode} {c.departmentName}
                  </td>
                )}
                <td style={{ whiteSpace: "nowrap" }}>{r.a.itemCode}</td>
                <td>
                  {r.k === 0 && (
                    <div style={{ fontSize: "9pt" }}>
                      #{r.i + 1} {r.e.receiptDate} · {r.e.noMerchant || !r.e.merchant ? "상호 없음" : r.e.merchant} · 영수증{" "}
                      {formatCents(r.e.receiptAmountCents)}
                      {r.e.partialReason ? ` · 일부만 청구(${r.e.partialReason})` : ""}
                    </div>
                  )}
                  {r.a.itemName} — {r.a.description}
                </td>
                <td className="num">{formatCents(r.a.amountCents).replace("$", "")}</td>
              </tr>
            ))}
            <tr>
              <td colSpan={2} style={{ textAlign: "right", fontWeight: 700 }}>합계 Total</td>
              <td className="num" style={{ fontWeight: 700 }}>{formatCents(c.totalCents)}</td>
            </tr>
          </tbody>
        </table>

        <div className="pr-section">청구인 인적사항 Claimant <small>*check 발행을 위한 영문이름 필수 기재</small></div>
        <table>
          <tbody>
            <tr>
              <td className="pr-label">한글 이름<small>Name</small></td>
              <td>{c.claimant.nameKo}</td>
              <td className="pr-label">영문 이름<small>Check Payable To:</small></td>
              <td>{c.claimant.nameEn}</td>
            </tr>
            <tr>
              <td className="pr-label">연락처: 전화/이메일<small>Contact: Phone/Email</small></td>
              <td colSpan={3}>{phone} / {c.claimant.email}</td>
            </tr>
            <tr>
              <td className="pr-label">주소 Address<small>(우편으로 받기 원하는 분)</small></td>
              <td colSpan={3}>{claimantAddr}</td>
            </tr>
          </tbody>
        </table>

        <div className="pr-section">수령인이 청구인과 다른 경우 <small>Fill out the below section if recipient is different from the claimant.</small></div>
        <table>
          <tbody>
            <tr>
              <td className="pr-label">Check Payable To (영문)</td>
              <td>{c.payee?.nameEn ?? ""}</td>
            </tr>
            <tr>
              <td className="pr-label">Mailing Address (수표보낼곳)</td>
              <td>{payeeAddr}</td>
            </tr>
          </tbody>
        </table>

        <table className="pr-approval" style={{ marginTop: "0.15in" }}>
          <thead>
            <tr>
              <th style={{ width: "50%" }}>부장 Department Leader Approval</th>
              <th>위원장 Elder Approval</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                이름 Name: {c.approvals?.dept?.holderName ?? ""}
                <div className="pr-esign">{approvalLine(c.approvals?.dept)}</div>
                <PrintApprovalProof value={deptProof} />
              </td>
              <td>
                이름 Name: {c.approvals?.chair?.holderName ?? ""}
                <div className="pr-esign">{approvalLine(c.approvals?.chair)}</div>
                <PrintApprovalProof value={chairProof} />
              </td>
            </tr>
          </tbody>
        </table>

        <table className="pr-approval" style={{ marginTop: "0.12in" }}>
          <thead>
            <tr><th>재정부 사용란 Finance Dept. Use Only</th></tr>
          </thead>
          <tbody>
            <tr>
              <td>
                재정부 승인: {c.approvals?.finance ? approvalLine(c.approvals.finance).replace("전자 승인: ", "") : ""}
                <br />
                수표 번호: {staffAll ? payment?.checkNumber ?? "" : ""} &nbsp; 발행일: {staffAll ? payment?.issuedDate ?? "" : ""} &nbsp; 입금 완료일:{" "}
                {staffAll && payment?.deposited ? fmtDate(payment.deposited.at) : ""}
              </td>
            </tr>
          </tbody>
        </table>
        <div className="pr-note">
          *영수증은 사용 내역의 순서(#번호)대로 다음 장부터 붙어 있습니다.
        </div>

        {files.map((f) => {
          const u = urls[f.fileId];
          return (
            <div className="pr-receipt-page" key={f.fileId}>
              <h3>
                영수증 #{f.receiptNo}
                {f.entry.fileIds.length > 1 ? ` (${f.page}/${f.entry.fileIds.length})` : ""} · {f.entry.receiptDate} ·{" "}
                {f.entry.merchant ?? "상호 없음"} · {formatCents(f.entry.receiptAmountCents)}
              </h3>
              {!u && <p>불러오는 중…</p>}
              {u === "error" && <p>영수증을 불러오지 못했습니다.</p>}
              {u && u !== "error" && u.contentType === "application/pdf" && (
                <PdfPages
                  url={u.url}
                  alt={`영수증 ${f.receiptNo}`}
                  onSettled={() => setLoaded((m) => ({ ...m, [f.fileId]: u.url }))}
                />
              )}
              {u && u !== "error" && u.contentType !== "application/pdf" && <img
                  src={u.url}
                  alt={`영수증 ${f.receiptNo}`}
                  onLoad={() => setLoaded((m) => ({ ...m, [f.fileId]: u.url }))}
                  onError={() => setLoaded((m) => ({ ...m, [f.fileId]: u.url }))}
                />}
            </div>
          );
        })}
      </div>
      </div>
    </main>
  );
}
