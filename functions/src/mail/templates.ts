// One template per MAIL_TYPES key (shared/mailTypes.ts). Korean, plain and friendly.
// Never include receipt images or mailing addresses (7.2 step 5). Claimant links appear only in `to` mails;
// cc mails (role "cc") get approver links (login needed) instead (7.1, 10.3).
import type { MailType } from "../shared/mailTypes";
import { formatCents } from "../shared/money";
import { canRevise, nextSubmissionIsLast } from "../shared/claimRules";
import { PATHS } from "../shared/urls";
import type { Block } from "./layout";
import type { ClaimantLinks } from "./mintLinks";

export interface TemplateCtx {
  data: Record<string, any>;
  cc: boolean;
  base: string;
  claimId: string | null;
  /** Links of the event's claim (to-mails only). */
  links: ClaimantLinks;
  /** Per-claim links for payment mails and link resends (to-mails only). */
  items: { claimNo: string; links: ClaimantLinks }[];
  /** Deposit link of the payment (check_sent, deposit_reminder). */
  depositLink: string | null;
  /** One-time account link minted from data.link. */
  oneTimeLink: string | null;
}

export interface TemplateOut {
  subject: string;
  blocks: Block[];
}

type Template = (c: TemplateCtx) => TemplateOut;

const STAGE: Record<string, string> = { dept: "부장", chair: "위원장", finance: "재정부" };
const stageName = (s: unknown) => STAGE[String(s)] ?? String(s ?? "");
const money = (n: unknown) => (typeof n === "number" ? formatCents(n) : "-");
const str = (v: unknown) => (v == null ? "" : String(v));
const nos = (v: unknown) => (Array.isArray(v) ? v.map(String).join(", ") : str(v));

function link(label: string, url: string | null | undefined): Block[] {
  return url ? [{ link: { label, url } }] : [];
}
const app = (c: TemplateCtx, path: string) => link("화면 열기 (로그인 필요)", `${c.base}${path}`);
const claimPage = (c: TemplateCtx) => (c.claimId ? app(c, PATHS.approverClaim(c.claimId)) : app(c, PATHS.approverQueue));

function claimantLinks(c: TemplateCtx): Block[] {
  if (c.cc) return claimPage(c);
  return [
    ...link("청구 내용 보기", c.links.view),
    ...link("수정해서 다시 제출", c.links.edit),
    ...link("청구 취소하기", c.links.cancel),
  ];
}

/** Missing round counts as round 1 (same default as claim_rejected). */
const revisable = (c: TemplateCtx) => canRevise(Number(c.data.round) || 1);
const NO_MORE_REVISION = "제출 가능한 횟수(10회)를 모두 사용하여 더 이상 다시 제출할 수 없습니다. 필요하면 청구를 취소해 주세요.";

function paymentLinks(c: TemplateCtx): Block[] {
  if (c.cc) return [];
  return [
    ...link("디파짓 완료 알리기", c.depositLink),
    ...c.items.flatMap((i) => link(`청구 ${i.claimNo} 보기`, i.links.view)),
  ];
}

const T: Record<MailType, Template> = {
  // ---- claimant ----
  claimant_email_code: (c) => ({
    subject: "이메일 확인 코드",
    blocks: [
      { p: `지출 청구서 작성을 위한 이메일 확인 코드입니다.` },
      { p: `확인 코드: ${str(c.data.code)}` },
      { p: `${str(c.data.minutes || 15)}분 안에 입력해 주세요. 본인이 요청하지 않았다면 이 메일을 무시하셔도 됩니다.` },
    ],
  }),
  claim_received: (c) => ({
    subject: `청구 ${str(c.data.claimNo)} 접수되었습니다`,
    blocks: [
      { p: "지출 청구서가 접수되었습니다. 결재가 진행되면 아래 링크에서 상태를 확인하실 수 있습니다." },
      { kv: [["청구 번호", str(c.data.claimNo)], ["부서", str(c.data.departmentName)], ["청구 금액", money(c.data.totalCents)]] },
      ...link("청구 내용 보기", c.links.view),
      { p: "이 링크는 본인만 쓰도록 다른 사람에게 전달하지 마세요." },
    ],
  }),
  claim_rejected: (c) => {
    const round = Number(c.data.round) || 1;
    const blocks: Block[] = [
      { p: `청구 ${str(c.data.claimNo)}이(가) ${stageName(c.data.stage)} 단계에서 반려되었습니다.` },
      {
        kv: [
          ["청구 번호", str(c.data.claimNo)],
          ["부서", str(c.data.departmentName)],
          ["청구 금액", money(c.data.totalCents)],
          ["회차", `${round}회차`],
          ["반려 사유", str(c.data.reason)],
        ],
      },
    ];
    if (!c.cc) {
      if (canRevise(round)) {
        blocks.push({ p: "내용을 고쳐서 다시 제출하실 수 있습니다. 반려 후 90일 안에 다시 제출하지 않으면 자동으로 취소됩니다." });
        if (nextSubmissionIsLast(round)) blocks.push({ p: "다음 제출이 마지막 기회입니다(최대 10회)." });
      } else {
        blocks.push({ p: NO_MORE_REVISION });
      }
    }
    return { subject: `청구 ${str(c.data.claimNo)} 반려 안내`, blocks: [...blocks, ...claimantLinks(c)] };
  },
  claim_reject_reminder_30: (c) => {
    const blocks: Block[] = [{ p: `반려된 청구 ${str(c.data.claimNo)}이(가) 30일째 수정되지 않았습니다. 반려 후 90일이 지나면 자동으로 취소됩니다.` }];
    // Same canRevise result as every other surface (6.6): after the last round only cancel is offered.
    if (!c.cc && !revisable(c)) blocks.push({ p: NO_MORE_REVISION });
    return { subject: `청구 ${str(c.data.claimNo)} 수정 안내`, blocks: [...blocks, ...claimantLinks(c)] };
  },
  claim_autocancel_warning_83: (c) => ({
    subject: `청구 ${str(c.data.claimNo)} 자동 취소 예정`,
    blocks: [
      {
        p:
          c.cc || revisable(c)
            ? `반려된 청구 ${str(c.data.claimNo)}이(가) 7일 뒤 자동으로 취소됩니다. 계속 청구하시려면 그 전에 수정해서 다시 제출해 주세요.`
            : `반려된 청구 ${str(c.data.claimNo)}이(가) 7일 뒤 자동으로 취소됩니다. ${NO_MORE_REVISION}`,
      },
      ...claimantLinks(c),
    ],
  }),
  claim_cancelled: (c) => ({
    subject: `청구 ${str(c.data.claimNo)} 취소되었습니다`,
    blocks: [
      {
        p:
          c.data.by === "auto"
            ? `반려 후 90일 동안 다시 제출되지 않아 청구 ${str(c.data.claimNo)}이(가) 자동으로 취소되었습니다.`
            : `요청하신 대로 청구 ${str(c.data.claimNo)}이(가) 취소되었습니다.`,
      },
      ...(c.data.reason ? [{ kv: [["사유", str(c.data.reason)]] as [string, string][] }] : []),
      ...(c.cc ? [] : link("청구 내용 보기", c.links.view)),
    ],
  }),
  claim_restored: (c) => ({
    subject: `청구 ${str(c.data.claimNo)} 복구 안내`,
    blocks: [
      { p: `취소되었던 청구 ${str(c.data.claimNo)}이(가) 복구되었습니다. 이전에 받은 링크는 더 이상 쓸 수 없으니 아래 새 링크를 이용해 주세요.` },
      { kv: [["사유", str(c.data.reason)]] },
      ...claimantLinks(c),
    ],
  }),
  check_sent: (c) => ({
    subject: `수표 ${str(c.data.checkNumber)} 발송 안내`,
    blocks: [
      { p: c.data.delivery === "mail" ? "청구하신 금액의 수표를 우편으로 보내 드렸습니다." : "청구하신 금액의 수표가 준비되었습니다. 교회에서 받아 가 주세요." },
      { kv: [["수표 번호", str(c.data.checkNumber)], ["금액", money(c.data.totalCents)], ["청구 번호", nos(c.data.claimNos)]] },
      { p: "수표를 은행에 입금(디파짓)하신 뒤 아래 버튼을 눌러 알려 주세요." },
      ...paymentLinks(c),
    ],
  }),
  deposit_reminder: (c) => ({
    subject: `수표 ${str(c.data.checkNumber)} 디파짓 확인 요청`,
    blocks: [
      { p: "보내 드린 수표의 디파짓 완료가 아직 확인되지 않았습니다. 입금하셨다면 아래 버튼을 눌러 알려 주세요. 발송 후 30일이 지나면 새 청구를 하실 수 없습니다." },
      { p: "이미 디파짓 완료를 누르셨다면 이 메일은 무시하세요." },
      { kv: [["수표 번호", str(c.data.checkNumber)], ["금액", money(c.data.totalCents)], ["청구 번호", nos(c.data.claimNos)]] },
      ...paymentLinks(c),
    ],
  }),
  deposit_links_resend: (c) => ({
    subject: "요청하신 청구 링크",
    blocks: [
      { p: "요청하신 청구 링크를 보내 드립니다. 이전에 받은 링크 대신 아래 링크를 이용해 주세요." },
      ...c.items.flatMap((i) => [
        { p: `청구 ${i.claimNo}` } as Block,
        ...link("청구 내용 보기", i.links.view),
        ...link("수정해서 다시 제출", i.links.edit),
        ...link("청구 취소하기", i.links.cancel),
        ...link("디파짓 완료 알리기", i.links.deposit),
      ]),
    ],
  }),
  deposited: (c) => ({
    subject: `수표 ${str(c.data.checkNumber)} 디파짓 완료`,
    blocks: [{ p: `수표 ${str(c.data.checkNumber)}의 디파짓 완료가 확인되었습니다. 감사합니다.` }, { kv: [["청구 번호", nos(c.data.claimNos)]] }],
  }),
  payment_void: (c) => ({
    subject: `수표 ${str(c.data.checkNumber)} 무효 안내`,
    blocks: [
      { p: `수표 ${str(c.data.checkNumber)}이(가) 무효 처리되었습니다. 이 수표는 입금하지 마세요. 새 수표를 다시 보내 드릴 예정입니다.` },
      { kv: [["청구 번호", nos(c.data.claimNos)], ["사유", str(c.data.reason)]] },
    ],
  }),

  // ---- approvers ----
  approval_request: (c) => {
    const resubmit = c.data.isResubmit ? ` 재제출 (${str(c.data.round)}회차)` : "";
    const blocks: Block[] = [
      { p: `${stageName(c.data.stage)} 결재를 기다리는 청구가 있습니다.` },
      ...(c.data.redirectedFromDeptName
        ? [{ p: `${str(c.data.redirectedFromDeptName)} 부장이 아직 없어 위원장 설정에 따라 대신 보내 드립니다.` }]
        : []),
      // 8.2: marker only; the comparison happens on the claim screen (login needed).
      ...(c.data.ownDupSuspect ? [{ p: "중복 의심: 같은 청구자의 이전 청구와 날짜·금액이 같은 영수증이 있습니다. 청구 화면에서 확인해 주세요." }] : []),
      {
        kv: [
          ["청구 번호", str(c.data.claimNo)],
          ["위원회·부서", `${str(c.data.committeeName)} / ${str(c.data.departmentName)}`],
          ["청구인", str(c.data.claimantName)],
          ["청구 금액", money(c.data.totalCents)],
        ],
      },
      ...claimPage(c),
    ];
    return { subject: `결재 요청: 청구 ${str(c.data.claimNo)}${resubmit}`, blocks };
  },
  finance_review_request: (c) => ({
    subject: `재정부 확인 요청: 청구 ${str(c.data.claimNo)}`,
    blocks: [
      { p: "위원장 승인이 끝난 청구가 재정부 확인을 기다리고 있습니다." },
      { kv: [["청구 번호", str(c.data.claimNo)], ["부서", str(c.data.departmentName)], ["청구 금액", money(c.data.totalCents)]] },
      ...claimPage(c),
    ],
  }),
  chair_unavailable: (c) => ({
    subject: `위원장 계정 사용 불가: 청구 ${str(c.data.claimNo)}`,
    blocks: [
      { p: `${str(c.data.committeeName)} 위원장 계정이 사용 중이 아니어서 청구 ${str(c.data.claimNo)}의 위원장 결재를 진행할 수 없습니다. 결재자를 재지정해 주세요.` },
      ...app(c, PATHS.adminQueue),
    ],
  }),
  admin_queue_entered: (c) => ({
    subject: `관리자 대기열: 청구 ${str(c.data.claimNo)}`,
    blocks: [
      { p: `청구 ${str(c.data.claimNo)} (${str(c.data.committeeName)})이(가) 관리자 대기열에 들어갔습니다. 결재자를 재지정해 주세요.` },
      ...app(c, PATHS.adminQueue),
    ],
  }),
  unregistered_leader_pending: (c) => ({
    subject: `등록 안 된 부장 계정에 대기 중인 청구 (${str(c.data.departmentName)})`,
    blocks: [
      { p: `${str(c.data.departmentName)} 부장 계정이 아직 등록되지 않아 결재를 기다리는 청구가 ${str(c.data.count)}건 있습니다. 부장 등록을 안내하거나 승인 요청 리다이렉트를 설정해 주세요.` },
      ...app(c, PATHS.committeeDepartments),
    ],
  }),
  redirect_changed: (c) => {
    const what =
      c.data.action === "set"
        ? `${str(c.data.departmentName)}의 승인 요청이 이제 ${str(c.data.targetDepartmentName)} 부장에게 전달됩니다.`
        : c.data.action === "auto_cleared"
          ? `${str(c.data.departmentName)} 부장 등록이 끝나 승인 요청 리다이렉트가 자동으로 해제되었습니다.`
          : `${str(c.data.departmentName)}의 승인 요청 리다이렉트가 해제되었습니다.`;
    return {
      subject: `승인 요청 리다이렉트 ${c.data.action === "set" ? "설정" : "해제"} (${str(c.data.departmentName)})`,
      blocks: [{ p: what }, ...(c.data.reason ? [{ kv: [["사유", str(c.data.reason)]] as [string, string][] }] : []), ...app(c, PATHS.approverQueue)],
    };
  },
  reassigned: (c) => ({
    subject: `결재자 재지정: 청구 ${str(c.data.claimNo)}`,
    blocks: [
      { p: `청구 ${str(c.data.claimNo)}의 ${stageName(c.data.stage)} 결재가 재지정되었습니다.` },
      { kv: [["사유", str(c.data.reason)]] },
      ...claimPage(c),
    ],
  }),
  stale_approval_reminder: (c) => ({
    subject: `결재 대기 ${str(c.data.days)}일: 청구 ${str(c.data.claimNo)}`,
    blocks: [{ p: `청구 ${str(c.data.claimNo)}이(가) ${str(c.data.days)}일째 결재를 기다리고 있습니다.` }, ...claimPage(c)],
  }),
  check_pending_overdue: (c) => ({
    subject: `수표 발송 대기 ${str(c.data.count)}건`,
    blocks: [{ p: `승인이 끝난 뒤 14일 넘게 수표 발송을 기다리는 청구가 ${str(c.data.count)}건 있습니다.` }, ...app(c, PATHS.financePayments)],
  }),
  unpaid_checks_weekly: (c) => {
    const items = Array.isArray(c.data.items) ? c.data.items : [];
    return {
      subject: `미입금 30일 넘은 수표 ${items.length}장`,
      blocks: [
        { p: "발송 후 30일이 넘도록 디파짓이 확인되지 않은 수표 목록입니다." },
        { list: items.map((i: any) => `수표 ${str(i.checkNumber)} · 발송일 ${str(i.sentOn)} · 청구 ${nos(i.claimNos)}`) },
        ...app(c, PATHS.financePayments),
      ],
    };
  },

  // ---- accounts ----
  registration_request: (c) => ({
    subject: `담당자 등록 신청: ${str(c.data.label || c.data.accountId)}`,
    blocks: [
      { p: `${str(c.data.label || c.data.accountId)} 계정에 ${str(c.data.holderName)} 님이 담당자 등록을 신청했습니다. 확인 후 승인 또는 반려해 주세요.` },
      ...app(c, PATHS.registrations),
    ],
  }),
  registration_approved: (c) => ({
    subject: "담당자 등록이 승인되었습니다",
    blocks: [
      { p: `${str(c.data.accountId)} 계정의 담당자 등록이 승인되었습니다. 아래 버튼을 눌러 새 비밀번호를 정하고 등록을 마쳐 주세요. 이 링크는 한 번만 쓸 수 있습니다.` },
      ...link("등록 마치기", c.oneTimeLink),
    ],
  }),
  registration_rejected: (c) => ({
    subject: "담당자 등록 신청 결과",
    blocks: [{ p: `${str(c.data.accountId)} 계정의 담당자 등록 신청이 반려되었습니다.` }, { kv: [["사유", str(c.data.reason)]] }],
  }),
  registration_completed: (c) => ({
    subject: `담당자 등록 완료: ${str(c.data.label || c.data.accountId)}`,
    blocks: [{ p: `${str(c.data.label || c.data.accountId)} 계정에 ${str(c.data.holderName)} 님의 등록이 끝났습니다.` }, ...app(c, PATHS.adminAccounts)],
  }),
  registration_escalated: (c) => {
    const what = c.data.kind === "password_reset" ? "비밀번호 재설정 요청" : "등록 신청";
    return {
      subject: `${c.data.kind === "password_reset" ? "비밀번호 재설정" : "등록"} 승인 지연: ${str(c.data.accountId)}`,
      blocks: [
        { p: `${str(c.data.accountId)} 계정의 ${what}이 3일 동안 처리되지 않아 관리자에게 넘어왔습니다. 확인 후 처리해 주세요.` },
        ...app(c, PATHS.registrations),
      ],
    };
  },
  password_reset_request: (c) => ({
    subject: `비밀번호 재설정 요청: ${str(c.data.accountId)}`,
    blocks: [{ p: `${str(c.data.accountId)} 계정의 비밀번호 재설정 요청이 있습니다. 본인이 맞는지 확인 후 처리해 주세요.` }, ...app(c, PATHS.registrations)],
  }),
  password_reset_link: (c) => ({
    subject: "비밀번호 재설정 링크",
    blocks: [
      { p: "비밀번호 재설정이 승인되었습니다. 아래 버튼을 눌러 새 비밀번호를 정해 주세요. 이 링크는 한 번만 쓸 수 있습니다." },
      ...link("새 비밀번호 정하기", c.oneTimeLink),
      { p: "본인이 요청하지 않았다면 재정부나 관리자에게 알려 주세요." },
    ],
  }),
  reset_blocked_pending: (c) => ({
    subject: `계정 리셋 보류: ${str(c.data.accountId)}`,
    blocks: [
      { p: `${str(c.data.accountId)} 계정에 처리 중인 청구가 ${str(c.data.openCount)}건 있어 계정을 리셋하지 못했습니다. 남은 건을 처리해 주세요.` },
      ...app(c, PATHS.approverQueue),
    ],
  }),
  notify_email_code: (c) => {
    const acc = c.data.accountId ? `${str(c.data.accountId)} 계정의 ` : "";
    const purpose = c.data.purpose === "recovery" ? "recovery" : c.data.purpose === "registration" ? "registration" : "notify";
    const head =
      purpose === "recovery"
        ? { subject: "비밀번호 재설정 확인 코드", p: `${acc}비밀번호 재설정을 위해 복구 이메일 주소를 확인하는 코드입니다.` }
        : purpose === "registration"
          ? { subject: "담당자 등록 이메일 확인 코드", p: `${acc}담당자 등록 신청에 쓸 이메일 주소를 확인하는 코드입니다.` }
          : { subject: "알림 이메일 확인 코드", p: `${acc}알림 이메일을 확인하는 코드입니다.` };
    return {
      subject: head.subject,
      blocks: [
        { p: head.p },
        { p: `확인 코드: ${str(c.data.code)}` },
        {
          p:
            purpose === "recovery"
              ? `${str(c.data.minutes || 15)}분 안에 입력해 주세요. 본인이 비밀번호 재설정을 요청하지 않았다면 이 코드를 아무에게도 알려 주지 말고 재정부나 관리자에게 알려 주세요.`
              : `${str(c.data.minutes || 15)}분 안에 입력해 주세요. 본인이 요청하지 않았다면 이 메일을 무시하셔도 됩니다.`,
        },
      ],
    };
  },
  leader_account_reset: (c) => {
    const name = str(c.data.label || c.data.departmentCode || c.data.accountId);
    return {
      subject: `부장 계정 리셋: ${name}`,
      blocks: [
        {
          p: `${name} 부장 계정이 리셋되어 미등록 상태입니다. 새 담당자에게 아이디(${str(c.data.accountId)})를 알리거나, 필요하면 같은 위원회의 다른 부장에게 승인 요청 리다이렉트를 설정해 주세요.`,
        },
        ...app(c, PATHS.committeeDepartments),
      ],
    };
  },
  notify_email_removed: (c) => ({
    subject: c.data.cause === "reset" ? "알림 수신이 종료되었습니다" : "알림 이메일이 삭제되었습니다",
    blocks: [
      {
        p:
          c.data.cause === "reset"
            ? `${str(c.data.accountId)} 계정이 리셋되어 이 주소로의 알림 수신이 종료되었습니다. 앞으로 이 계정의 알림은 이 주소로 오지 않습니다.`
            : c.data.by === "admin"
              ? `관리자가 이 주소를 ${str(c.data.accountId)} 계정의 알림 이메일에서 삭제했습니다. 앞으로 이 계정의 알림은 이 주소로 오지 않습니다.`
              : `이 주소가 ${str(c.data.accountId)} 계정의 알림 이메일에서 삭제되었습니다. 앞으로 이 계정의 알림은 이 주소로 오지 않습니다.`,
      },
    ],
  }),
  notify_test: (c) => ({
    subject: "시험 알림",
    blocks: [{ p: `${str(c.data.accountId)} 계정의 시험 알림입니다. 이 메일을 받으셨다면 알림 설정이 잘 되어 있습니다.` }],
  }),
  // Security code mails (7.1 보안용 확인 메일): fixed address, code only, no links.
  initial_login_code: (c) => ({
    subject: "처음 로그인 확인 코드",
    blocks: [
      { p: `${str(c.data.label || c.data.accountId)} 계정의 처음 로그인(담당자 등록)을 위해 이 로그인 메일을 확인하는 코드입니다.` },
      { p: `확인 코드: ${str(c.data.code)}` },
      { p: `${str(c.data.minutes || 15)}분 안에 입력해 주세요. 본인이 로그인하지 않았다면 이 코드를 아무에게도 알려 주지 말고 관리자에게 알려 주세요.` },
    ],
  }),
  login_email_recheck_code: (c) => ({
    subject: "로그인 메일 확인 코드",
    blocks: [
      { p: `${str(c.data.accountId)} 계정의 새 로그인 메일을 확인하는 코드입니다. 확인하면 이 주소로 알림을 받습니다.` },
      { p: `확인 코드: ${str(c.data.code)}` },
      { p: `${str(c.data.minutes || 15)}분 안에 입력해 주세요. 본인이 요청하지 않았다면 이 메일을 무시하셔도 됩니다.` },
    ],
  }),
  registration_cancelled: (c) => ({
    subject: `담당자 등록 신청이 취소되었습니다: ${str(c.data.label || c.data.accountId)}`,
    blocks: [
      {
        p:
          c.data.audience === "approver"
            ? `${str(c.data.label || c.data.accountId)} 계정의 로그인 아이디가 바뀌어, 진행 중이던 담당자 등록 신청(과 보낸 등록 완료 링크)이 취소되었습니다. 새 담당자는 새 로그인 아이디로 처음 로그인부터 다시 등록해야 합니다.`
            : `${str(c.data.label || c.data.accountId)} 계정의 로그인 아이디가 바뀌어 다시 등록해야 합니다. 새 로그인 아이디로 처음 로그인부터 다시 해 주세요. 새 로그인 아이디는 관리자에게 확인해 주세요.`,
      },
    ],
  }),
  initial_login_expired: (c) => ({
    subject: "초기 로그인 기한이 지난 계정",
    blocks: [
      { p: "초기 로그인 기한이 지났거나 잠긴 계정이 있습니다. 필요하면 등록 권한을 다시 발급해 주세요." },
      { list: (Array.isArray(c.data.accountIds) ? c.data.accountIds : []).map(String) },
      ...app(c, PATHS.adminAccounts),
    ],
  }),
  credential_op_stuck: (c) => ({
    subject: "멈춘 자격 증명 작업",
    blocks: [{ p: `끝나지 않은 자격 증명 변경 작업이 ${str(c.data.count)}건 있습니다.` }, ...app(c, PATHS.adminAccounts)],
  }),
  last_finance_quarantined: (c) => ({
    subject: "재정부 처리자 없음",
    blocks: [
      { p: `사용 중인 재정부 계정이 없습니다. 재정부 단계에 ${str(c.data.openWork)}건이 기다리고 있습니다. 재정부 계정을 빨리 복구하거나 추가해 주세요.` },
      ...app(c, PATHS.adminAccounts),
    ],
  }),

  // ---- operations ----
  mail_sender_test: (c) => ({
    subject: "메일 발송 설정 시험 메일",
    blocks: [
      { p: "메일 발송 설정 변경을 위한 시험 메일입니다. 이 메일이 새 설정으로 보내졌습니다." },
      { p: "아래 버튼을 눌러 확인 화면을 연 뒤 [적용]을 눌러야 설정이 바뀝니다. 링크는 30분 동안만 쓸 수 있습니다." },
      ...link("확인 화면 열기", c.oneTimeLink),
      { p: "본인이 요청하지 않았다면 적용하지 말고 다른 관리자에게 알려 주세요." },
    ],
  }),
  mail_failures_summary: (c) => ({
    subject: `메일 발송 실패 ${str(c.data.count)}건`,
    blocks: [{ p: `보내지 못한 메일이 ${str(c.data.count)}건 있습니다. 목록을 확인하고 다시 보내 주세요.` }, ...app(c, PATHS.adminMailJobs)],
  }),
  mail_daily_volume_warning: (c) => ({
    subject: `오늘 보낸 메일 ${str(c.data.count)}통`,
    blocks: [
      { p: `오늘 보낸 메일이 ${str(c.data.count)}통을 넘었습니다. 발송 계정의 하루 한도(약 2,000통)에 가까워지면 메일이 늦어질 수 있습니다.` },
      ...app(c, PATHS.adminMailJobs),
    ],
  }),
  job_failed: (c) => jobFailed(c),
};

/** job_failed, including the auth alerts of cleanupAuthAccounts (job = '<kind>:<accountId>' or a job name). */
function jobFailed(c: TemplateCtx): TemplateOut {
  const job = str(c.data.job);
  const [kind, ...rest] = job.split(":");
  const id = rest.join(":");
  const err: Block[] = c.data.error ? [{ kv: [["오류", str(c.data.error).slice(0, 300)]] }] : [];
  switch (kind) {
    case "auth_email_mismatch_last_admin":
      return {
        subject: `긴급: 유일한 관리자 계정 로그인 주소 불일치 (${id})`,
        blocks: [
          { p: `관리자 계정 ${id}의 로그인용(Auth) 이메일이 저장된 값과 다릅니다. 이 계정이 사용 중인 유일한 관리자 계정이라 다른 관리자가 처리할 수 없습니다.` },
          { p: "운영자(프로젝트 소유 권한)는 지금 바로 scripts/recover-admin을 실행해 관리자 계정을 복구해 주세요." },
          ...err,
          ...app(c, PATHS.adminAudit),
        ],
      };
    case "auth_email_mismatch":
      return {
        subject: `로그인 주소 불일치: ${id}`,
        blocks: [
          { p: `계정 ${id}의 로그인용(Auth) 이메일이 저장된 값과 다릅니다. 누군가 로그인 정보를 바꿨을 수 있으니 계정을 확인하고 필요하면 리셋해 주세요.` },
          ...err,
          ...app(c, PATHS.adminAccounts),
        ],
      };
    case "auth_unknown_users":
      return {
        subject: "알 수 없는 로그인 사용자 발견",
        blocks: [
          { p: "어느 계정에도 연결되지 않은 로그인(Auth) 사용자가 발견되었습니다. 감사 기록을 확인해 주세요." },
          ...err,
          ...app(c, PATHS.adminAudit),
        ],
      };
    case "cleanupAuthAccounts":
      return {
        subject: "로그인 사용자 정리 작업 실패",
        blocks: [
          { p: "로그인(Auth) 사용자 정리 작업(cleanupAuthAccounts)이 끝나지 않았거나 실패했습니다. 다음 실행에서 다시 시도합니다." },
          ...err,
          ...app(c, PATHS.adminAudit),
        ],
      };
    default:
      return {
        subject: `예약 작업 실패: ${job}`,
        blocks: [{ p: `예약 작업 ${job}이(가) 끝나지 않았거나 실패했습니다.` }, { kv: [["오류", str(c.data.error).slice(0, 300)]] }, ...app(c, PATHS.adminAudit)],
      };
  }
}

export function hasTemplate(type: string): type is MailType {
  return Object.prototype.hasOwnProperty.call(T, type);
}

export function template(type: MailType): Template {
  return T[type];
}
