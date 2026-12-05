import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import { claimIdByNo, clearRateLimits, db, getClaim } from "../helpers/admin";
import { ACCOUNTS, COMMITTEE } from "../helpers/accounts";
import { pastDate, randomAmount, randomMerchant, submitNewClaim, uniqueEmail } from "../helpers/claimant";
import { receiptJpeg } from "../helpers/images";
import { withEmulatorAppCheck } from "../helpers/appCheck";
import { login, newActor, openFromQueue } from "../helpers/staff";

const modeDoc = () => db.doc("settings/signature");
const signatureFunctions = [
  "getClaimApprovalMode", "getClaimApprovalResume", "prepareClaimApproval", "prepareUnsignedClaimApproval", "approveClaim",
  "getClaimApprovalProofs", "listMySignatures", "saveMySignature", "deleteMySignature",
  "setClaimApprovalMode", "configureSignatureAi",
];

async function setMode(mode: "required" | "outage", generation: number) {
  await modeDoc().set({
    mode, generation, outageId: mode === "outage" ? `e2e-outage-${generation}` : null,
    outageStartedAt: mode === "outage" ? new Date() : null, unsignedApprovals: 0,
  }, { merge: true });
}

async function submit(page: Page, tag: string) {
  const { claimNo } = await submitNewClaim(page, {
    email: uniqueEmail(tag), committee: COMMITTEE.code, dept: COMMITTEE.deptCode,
    claimant: { nameKo: "서명시험", nameEn: "SIGNATURE TEST", phone: "213-555-0101" },
    receipts: [{
      file: await receiptJpeg(tag), date: pastDate(8), merchant: randomMerchant("Signature"),
      amount: randomAmount(), itemCode: COMMITTEE.itemCode, description: "결재 서명 시험",
    }],
  });
  return { claimNo, claimId: await claimIdByNo(claimNo) };
}

async function draw(page: Page) {
  const canvas = page.getByLabel("서명 입력 영역", { exact: true });
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  const point = (x: number, y: number) => page.mouse.move(box!.x + x * box!.width, box!.y + y * box!.height, { steps: 4 });
  await point(0.18, 0.68);
  await page.mouse.down();
  await point(0.30, 0.24);
  await point(0.41, 0.72);
  await point(0.52, 0.36);
  await point(0.65, 0.65);
  await point(0.82, 0.45);
  await page.mouse.up();
}

async function clearLeaderLibrary() {
  const account = db.doc(`users/${ACCOUNTS.leader.accountId}`);
  const holder = account.collection("holders").doc(String((await account.get()).get("holderRound")));
  const batch = db.batch();
  for (const item of (await holder.collection("signatureLibrary").get()).docs) batch.delete(item.ref);
  batch.delete(holder.collection("signatureCounts").doc("current"));
  await batch.commit();
}

async function registerFromApproval(leader: Page, fromPng = false) {
  await leader.locator(".wf-detail-actions").getByRole("button", { name: "승인", exact: true }).click();
  const dialog = leader.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "승인 내용 확인" })).toBeDisabled();
  await expect(dialog.getByLabel("직접 서명", { exact: true })).toHaveCount(0);
  await dialog.getByRole("link", { name: "서명 등록하기" }).click();
  const library = leader.getByRole("region", { name: "내 서명" });
  if (fromPng) {
    const samplePng = await leader.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 230;
      canvas.height = 80;
      const pen = canvas.getContext("2d")!;
      pen.lineWidth = 4;
      pen.beginPath();
      pen.moveTo(25, 58); pen.lineTo(85, 20); pen.lineTo(125, 56); pen.lineTo(200, 30);
      pen.stroke();
      return canvas.toDataURL("image/png").split(",")[1];
    });
    const file = library.getByRole("button", { name: /^(휴대폰에서 가져오기|사진 가져오기)$/ });
    await expect(library.getByRole("button", { name: "사진 찍기" })).toHaveCount(0);
    await file.focus();
    await expect(file).toBeFocused();
    await expect(library.getByLabel("서명 PNG 불러오기")).toHaveCount(0);
    const [chooser] = await Promise.all([leader.waitForEvent("filechooser"), file.press("Enter")]);
    await chooser.setFiles({ name: "synthetic-signature.png", mimeType: "image/png", buffer: Buffer.from(samplePng, "base64") });
    await expect(library.getByRole("img", { name: "불러온 서명 PNG 미리보기" })).toBeVisible();
    const save = library.getByRole("button", { name: "저장", exact: true });
    await expect(save).toBeDisabled();
    const attest = library.getByRole("checkbox", { name: "선택한 이미지는 본인 서명입니다." });
    await attest.focus();
    await leader.keyboard.press("Space");
    await expect(save).toBeEnabled();
  } else {
    await leader.getByRole("button", { name: "화면에 서명", exact: true }).click();
    await draw(leader);
    await expect(library.getByRole("img", { name: "저장할 서명 미리보기" })).toHaveCount(0);
  }
  await leader.getByLabel("별칭 (선택)").fill("첫 등록 서명");
  await library.getByRole("button", { name: "저장", exact: true }).click();
  await expect(library.getByRole("img", { name: "저장한 서명", exact: true })).toHaveCount(1);
}

let signatureSettings: FirebaseFirestore.DocumentData | undefined;
test.beforeEach(async () => {
  signatureSettings = (await modeDoc().get()).data();
  await clearRateLimits();
});
test.afterEach(async () => {
  if (signatureSettings) await modeDoc().set(signatureSettings);
  else await modeDoc().delete();
});

test("부장은 AI 없이 PNG 등록 후 승인하고 위원장은 저장본으로 승인하며 재정부는 증빙을 확인한다", async ({ page, browser }, info) => {
  await setMode("required", 101);
  await modeDoc().set({ aiEnabled: false }, { merge: true });
  await clearLeaderLibrary();
  const { claimNo, claimId } = await submit(page, `q70-${info.project.name}`);

  const dept = await newActor(browser, info);
  await withEmulatorAppCheck(dept, signatureFunctions);
  await login(dept, ACCOUNTS.leader);
  await openFromQueue(dept, claimNo);
  await registerFromApproval(dept, true);
  await dept.getByRole("button", { name: "청구서로 돌아가 승인 계속" }).click();
  const deptDialog = dept.getByRole("dialog");
  await expect(deptDialog).toBeVisible();
  expect((await getClaim(claimId)).status).toBe("dept_review");
  await deptDialog.getByLabel("직접 서명", { exact: true }).check();
  await draw(dept);
  await deptDialog.getByRole("button", { name: "승인 내용 확인" }).click();
  await deptDialog.getByRole("button", { name: "서명하고 승인" }).click();
  await expect.poll(async () => (await getClaim(claimId)).status).toBe("chair_review");

  const chair = await newActor(browser, info);
  await withEmulatorAppCheck(chair, signatureFunctions);
  await login(chair, ACCOUNTS.chair);
  await chair.goto("/me");
  await chair.getByRole("button", { name: "서명 추가", exact: true }).click();
  await chair.getByRole("button", { name: "화면에 서명", exact: true }).click();
  await draw(chair);
  const alias = `결재 시험 ${info.project.name}`;
  await chair.getByLabel("별칭 (선택)").fill(alias);
  await chair.getByRole("region", { name: "내 서명" }).getByRole("button", { name: "저장", exact: true }).click();
  await expect(chair.getByText(alias, { exact: true })).toBeVisible();

  await chair.goto("/app");
  await openFromQueue(chair, claimNo);
  await chair.getByText("진행 기록", { exact: true }).click();
  await chair.getByRole("button", { name: "결재자 연락처", exact: true }).first().click();
  await expect(chair.getByRole("dialog").getByText(ACCOUNTS.leader.notifyEmail, { exact: true })).toBeVisible();
  await chair.getByRole("dialog").getByRole("button", { name: "닫기", exact: true }).click();
  await chair.locator(".wf-detail-actions").getByRole("button", { name: "승인", exact: true }).click();
  const chairDialog = chair.getByRole("dialog");
  await chairDialog.getByLabel("저장된 서명 불러오기", { exact: true }).check();
  await chairDialog.getByLabel(alias, { exact: true }).check();
  await chairDialog.getByRole("button", { name: "승인 내용 확인" }).click();
  await chairDialog.getByRole("button", { name: "서명하고 승인" }).click();
  await expect.poll(async () => (await getClaim(claimId)).status).toBe("finance_review");

  const finance = await newActor(browser, info);
  await withEmulatorAppCheck(finance, signatureFunctions);
  await login(finance, ACCOUNTS.finance);
  await openFromQueue(finance, claimNo);
  await finance.getByText("진행 기록", { exact: true }).click();
  await expect(finance.getByRole("button", { name: "서명 보기", exact: true })).toHaveCount(2);
  const proof = await db.collection(`claims/${claimId}/approvalProofs`).get();
  expect(proof.size).toBe(2);
  for (const item of proof.docs) expect(item.get("png")).toBeTruthy();
});

test("서명 등록 사이에 배정 버전이 바뀌면 예전 승인 창을 다시 열지 않는다", async ({ page, browser }, info) => {
  await setMode("required", 301);
  await clearLeaderLibrary();
  const { claimNo, claimId } = await submit(page, `q72-stale-${info.project.name}`);
  const leader = await newActor(browser, info);
  await withEmulatorAppCheck(leader, signatureFunctions);
  await login(leader, ACCOUNTS.leader);
  await openFromQueue(leader, claimNo);
  await registerFromApproval(leader);

  const claim = await getClaim(claimId);
  await db.doc(`claims/${claimId}`).update({ assignmentVersion: (claim.assignmentVersion ?? 0) + 1 });
  await leader.getByRole("button", { name: "청구서로 돌아가 승인 계속" }).click();
  await expect(leader.getByRole("heading", { name: claimNo })).toBeVisible();
  await expect(leader.getByText(/승인 준비가 만료되었거나 청구가 바뀌었습니다|청구 상태나 담당자가 변경되었습니다|청구가 바뀌었습니다/)).toBeVisible();
  await expect(leader.getByRole("dialog")).toHaveCount(0);
  expect((await getClaim(claimId)).status).toBe("dept_review");
});

test("장애 모드에서는 별도의 서명 없는 승인과 이력 표시를 사용한다", async ({ page, browser }, info) => {
  await setMode("outage", 202);
  const { claimNo, claimId } = await submit(page, `q70-outage-${info.project.name}`);
  const leader = await newActor(browser, info);
  await withEmulatorAppCheck(leader, signatureFunctions);
  await login(leader, ACCOUNTS.leader);
  await openFromQueue(leader, claimNo);
  await leader.locator(".wf-detail-actions").getByRole("button", { name: "서명 없이 승인", exact: true }).click();
  const dialog = leader.getByRole("dialog");
  await expect(dialog.getByText(/서명 기능 장애로 서명 없이 승인합니다/)).toBeVisible();
  await dialog.getByRole("button", { name: "서명 없이 승인", exact: true }).click();
  await expect.poll(async () => (await getClaim(claimId)).status).toBe("chair_review");
  expect((await modeDoc().get()).get("unsignedApprovals")).toBe(1);
  const chair = await newActor(browser, info);
  await withEmulatorAppCheck(chair, signatureFunctions);
  await login(chair, ACCOUNTS.chair);
  await openFromQueue(chair, claimNo);
  await chair.getByText("진행 기록", { exact: true }).click();
  await expect(chair.getByText("서명 기능 장애 중 승인", { exact: true })).toBeVisible();
});

test("the signature photo preview and selected PNG contain only black and white", async ({ page }, info) => {
  await withEmulatorAppCheck(page, signatureFunctions);
  const synthetic = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360">
    <defs><linearGradient id="paper"><stop stop-color="#f6ecd9"/><stop offset="1" stop-color="#9c9dba"/></linearGradient></defs>
    <rect width="480" height="360" fill="url(#paper)"/>
    <path d="M100 212 Q140 125 180 181 T261 176 T360 163" fill="none" stroke="#292e48" stroke-width="8"/>
  </svg>`);
  const photo = await sharp(synthetic).png().toBuffer();
  const response = { json: { result: { items: [], ai: { enabled: true, agreed: false, noticeVersion: "fixture" } } } };
  await page.route("**/listMySignatures", (route) => route.request().method() === "POST" ? route.fulfill(response) : route.continue());
  await page.route("**/setMySignatureConsent", (route) => route.request().method() === "POST"
    ? route.fulfill({ json: { result: { agreed: true, noticeVersion: "fixture" } } }) : route.continue());
  let submittedPhoto: Buffer | undefined;
  await page.route("**/extractMySignature", (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const request = route.request().postDataJSON().data;
    if (request.mode === "start") submittedPhoto = Buffer.from(request.photoBase64, "base64");
    return route.fulfill({ json: { result: { status: "failed", reason: "signature_extraction_unsuitable" } } });
  });
  await login(page, ACCOUNTS.leader);
  await page.goto("/me");
  const library = page.getByRole("region", { name: "내 서명" });
  await library.getByRole("button", { name: "서명 추가", exact: true }).click();
  const importer = library.getByRole("button", {
    name: info.project.name === "phone" ? "휴대폰에서 가져오기" : "사진 가져오기",
    exact: true,
  });
  const [picker] = await Promise.all([page.waitForEvent("filechooser"), importer.click()]);
  await picker.setFiles({ name: "synthetic.png", mimeType: "image/png", buffer: photo });
  await expect(library.getByRole("button", { name: /^(사진 찍기|사진첩에서 불러오기|파일에서 불러오기)$/ })).toHaveCount(0);
  await expect(library.getByRole("button", { name: "이 PNG를 그대로 등록" })).toBeVisible();
  const selection = library.getByRole("group", { name: "서명 영역 선택" });
  await expect(selection.getByRole("slider")).toHaveCount(0);
  const preview = selection.getByLabel("흑백 서명 사진", { exact: true });
  await expect.poll(() => preview.evaluate((canvas: HTMLCanvasElement) => {
    const pixels = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
    return [...new Set(pixels)].sort((a, b) => a - b);
  })).toEqual([0, 255]);
  const outline = selection.locator("polygon");
  const initial = await outline.getAttribute("points");
  const handle = selection.locator("circle").first();
  await handle.scrollIntoViewIfNeeded();
  const handleBox = (await handle.boundingBox())!;
  const photoBox = (await preview.boundingBox())!;
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(photoBox.x + photoBox.width * 0.12, photoBox.y + photoBox.height * 0.15, { steps: 5 });
  await page.mouse.up();
  await expect(outline).not.toHaveAttribute("points", initial!);
  const corner = selection.getByRole("button", { name: /^왼쪽 위 모서리/ });
  await corner.focus();
  await corner.press("ArrowRight");
  await corner.press("ArrowDown");
  await expect(outline).not.toHaveAttribute("points", initial!);
  const [tl, tr, br, bl] = (await outline.getAttribute("points"))!.split(" ").map((point) => point.split(","));
  expect([tl[1], tr[0], br[1], bl[0]]).toEqual([tr[1], br[0], bl[1], tl[0]]);
  expect(br.join(",")).toBe(initial!.split(" ")[2]);
  const selected = await outline.getAttribute("points");
  const previewCrop = library.getByRole("button", { name: "자른 영역 보기", exact: true });
  const cropped = library.getByLabel("자른 서명 사진 미리보기", { exact: true });
  await previewCrop.click();
  await expect(cropped).toBeVisible();
  await expect(preview).toHaveCount(0);
  await library.getByRole("button", { name: "원본으로 돌아가기", exact: true }).click();
  await expect(preview).toBeVisible();
  await expect(outline).toHaveAttribute("points", selected!);
  await previewCrop.click();
  await expect.poll(() => cropped.evaluate((canvas: HTMLCanvasElement) => canvas.width)).toBeGreaterThan(300);
  const previewData = await cropped.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL("image/png").split(",")[1]);

  const extract = library.getByRole("button", { name: "AI로 서명 추출" });
  await expect(extract).toBeDisabled();
  await library.getByRole("checkbox", { name: /AI로 보내는 데 동의/ }).check();
  await extract.click();
  await expect(library.getByRole("alert")).toHaveText(/획에 여백/);
  const image = sharp(submittedPhoto!);
  const sent = await image.metadata();
  expect(sent.format).toBe("png");
  expect(sent.width).toBeLessThan(480);
  expect(sent.height).toBeLessThan(360);
  const sentPixels = await image.removeAlpha().raw().toBuffer();
  const previewPixels = await sharp(Buffer.from(previewData, "base64")).removeAlpha().raw().toBuffer();
  expect(sentPixels.equals(previewPixels)).toBe(true);
  expect([...new Set(sentPixels)].sort((a, b) => a - b)).toEqual([0, 255]);
});
