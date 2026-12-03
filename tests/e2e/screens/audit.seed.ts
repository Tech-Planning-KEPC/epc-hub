// Seed data for the layout audit (design 8.3.6 화면 상태: 채워진 상태). Runs once before the audit projects
// (project "audit-seed") and writes <AUDIT>/seed.json. Reused while the claims are still in the emulator with the
// expected status (a fresh emulator start seeds again).
//   long     — long merchant (≥30 chars) and long names; approved through finance → pending in 수표 발송, print page
//   rejected — rejected by the leader → claimant edit link (/claim/edit)
//   dept     — waiting for the leader (결재 대기, approve sheet)
//   chair    — waiting for the chair
//   finance  — waiting for finance
import { expect, test, type Page } from "@playwright/test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { claimIdByNo, clearRateLimits, getClaim } from "../helpers/admin";
import { ACCOUNTS, COMMITTEE } from "../helpers/accounts";
import { pastDate, randomAmount, randomLetters, submitNewClaim, uniqueEmail, type ReceiptInput } from "../helpers/claimant";
import { receiptJpeg } from "../helpers/images";
import { linkTo, readMail } from "../helpers/mail";
import { approve, login, newActor, openFromQueue, reject } from "../helpers/staff";
import { LONG, OUT, readSeed, SEED_FILE, type Seed } from "./audit-lib";

const EXPECTED: Record<keyof Seed, string> = {
  long: "check_pending",
  rejected: "rejected",
  dept: "dept_review",
  chair: "chair_review",
  finance: "finance_review",
  sent: "check_sent",
};

async function seedStillValid(): Promise<boolean> {
  if (!existsSync(SEED_FILE)) return false;
  try {
    const s = readSeed();
    if (!s.dept.viewUrl || !s.sent?.depositUrl) return false;
    for (const k of Object.keys(EXPECTED) as (keyof Seed)[]) {
      const c = await getClaim(s[k].id);
      if (!c || c.status !== EXPECTED[k]) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const receipt = async (tag: string, merchant: string, daysBack: number, description = "점검용 영수증"): Promise<ReceiptInput> => ({
  file: await receiptJpeg(tag),
  date: pastDate(daysBack),
  merchant,
  amount: randomAmount(),
  itemCode: COMMITTEE.itemCode,
  description,
});

async function submit(page: Page, tag: string, receipts: ReceiptInput[], claimant = { nameKo: "홍길동", nameEn: "GILDONG HONG", phone: "213-555-0101" }) {
  await clearRateLimits();
  const email = uniqueEmail(`audit-${tag}`);
  const { claimNo } = await submitNewClaim(page, { email, committee: COMMITTEE.code, dept: COMMITTEE.deptCode, receipts, claimant });
  return { id: await claimIdByNo(claimNo), no: claimNo, email };
}

test("seed audit data", async ({ page, browser }, info) => {
  test.setTimeout(900_000);
  if (await seedStillValid()) {
    test.info().annotations.push({ type: "seed", description: "reused existing seed" });
    return;
  }
  const long = await submit(
    page,
    "long",
    [
      await receipt("audit-long-1", LONG.merchant(randomLetters(5)), 3, LONG.description),
      await receipt("audit-long-2", `Costco Wholesale ${randomLetters(4)}`, 4),
    ],
    { nameKo: LONG.nameKo, nameEn: LONG.nameEn, phone: "213-555-0199" },
  );
  const rejected = await submit(page, "rej", [await receipt("audit-rej", `Vons ${randomLetters(5)}`, 5)]);
  const dept = await submit(page, "dept", [await receipt("audit-dept", `Target ${randomLetters(5)}`, 6)]);
  const chair = await submit(page, "chair", [await receipt("audit-chair", `H Mart ${randomLetters(5)}`, 7)]);
  const finance = await submit(page, "fin", [await receipt("audit-fin", `Ralphs ${randomLetters(5)}`, 8)]);
  const sent = await submit(page, "sent", [await receipt("audit-sent", `Trader Joe's ${randomLetters(5)}`, 9)],
    { nameKo: LONG.nameKo, nameEn: "AUDIT SAMANTHA CHRISTOPHERSON", phone: "213-555-0198" });

  const leader = await newActor(browser, info);
  await login(leader, ACCOUNTS.leader);
  for (const c of [long, chair, finance, sent]) {
    await openFromQueue(leader, c.no);
    await approve(leader, c.no);
  }
  await openFromQueue(leader, rejected.no);
  await reject(leader, rejected.no, "영수증 사진이 흐려서 금액이 잘 보이지 않습니다. 다시 찍어서 올려 주세요.");

  const chairP = await newActor(browser, info);
  await login(chairP, ACCOUNTS.chair);
  for (const c of [long, finance, sent]) {
    await expect.poll(async () => (await getClaim(c.id)).status, { timeout: 30_000 }).toBe("chair_review");
    await openFromQueue(chairP, c.no);
    await approve(chairP, c.no);
  }

  const fin = await newActor(browser, info);
  await login(fin, ACCOUNTS.finance);
  await expect.poll(async () => (await getClaim(long.id)).status, { timeout: 30_000 }).toBe("finance_review");
  await openFromQueue(fin, long.no);
  await expect(fin.getByText("후보 계산 완료").first()).toBeVisible({ timeout: 60_000 });
  await approve(fin, long.no);
  await expect.poll(async () => (await getClaim(long.id)).status, { timeout: 30_000 }).toBe("check_pending");

  await fin.getByRole("link", { name: "결재 대기", exact: true }).first().click();
  await openFromQueue(fin, sent.no);
  await expect(fin.getByText("후보 계산 완료").first()).toBeVisible({ timeout: 60_000 });
  await approve(fin, sent.no);
  await expect.poll(async () => (await getClaim(sent.id)).status).toBe("check_pending");
  await fin.goto("/finance/payments");
  await fin.locator(".card").filter({ has: fin.getByText("AUDIT SAMANTHA CHRISTOPHERSON", { exact: true }) })
    .locator("label", { hasText: sent.no }).locator('input[type="checkbox"]').check();
  const checkNumber = String(100000 + Math.floor(Math.random() * 800000));
  await fin.locator("#checkNumber").fill(checkNumber);
  await fin.locator("#amount").fill(((await getClaim(sent.id)).totalCents / 100).toFixed(2));
  await fin.getByRole("button", { name: /수표 발송 \(/ }).click();
  await expect.poll(async () => (await getClaim(sent.id)).status).toBe("check_sent");
  const paymentId = (await getClaim(sent.id)).paymentId as string;
  const depositUrl = linkTo(await readMail({ type: "check_sent", paymentId, address: sent.email }), "/claim/deposit");

  await expect.poll(async () => (await getClaim(rejected.id)).status, { timeout: 30_000 }).toBe("rejected");
  const editUrl = linkTo(await readMail({ type: "claim_rejected", claimId: rejected.id, address: rejected.email }), "/claim/edit");
  const viewUrl = linkTo(await readMail({ type: "claim_received", claimId: long.id, address: long.email }), "/claim/view");

  const seed: Seed = {
    long: { ...long, viewUrl, payeeNameEn: LONG.nameEn },
    rejected: { ...rejected, editUrl },
    dept: { ...dept, viewUrl: linkTo(await readMail({ type: "claim_received", claimId: dept.id, address: dept.email }), "/claim/view") },
    chair,
    finance,
    sent: { ...sent, checkNumber, depositUrl },
  };
  mkdirSync(OUT, { recursive: true });
  writeFileSync(SEED_FILE, JSON.stringify(seed, null, 1));
  for (const p of [leader, chairP, fin]) await p.context().close();
});
