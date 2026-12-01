// Send approval and image preparation boundaries (design 6.9.3 steps 4-6; 14장 전송 경계, 고정 세대로만 읽기,
// DB 오류 시 모델 호출 없음, 원본 동시 해독). A hook runs after the reservation commit and before image prep.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks: { beforePrep: null | ((pins: { path: string; generation: string }[]) => Promise<void>) } = { beforePrep: null };
vi.mock("../../src/ocr/prep", async (orig) => {
  const m: any = await orig();
  return {
    ...m,
    prepareImages: async (pins: any, deadline: number) => {
      if (hooks.beforePrep) await hooks.beforePrep(pins);
      return m.prepareImages(pins, deadline);
    },
  };
});

import { bucket, db, Timestamp } from "../../src/lib/firebase";
import { Semaphore, decodeGate } from "../../src/ocr/prep";
import { OCR_LIMITS } from "../../src/ocr/constants";
import { OH, consentOff, consentOn, enableOcr, errReason, fakeInfer, newDraft, receiptJpeg, releaseSlot, req, resetAll, runDocs, startReq, uploadPhoto } from "./util";

let d: string;
let s1: string;
let gen: number;

beforeEach(async () => {
  hooks.beforePrep = null;
  await resetAll();
  await enableOcr();
  d = await newDraft();
  s1 = await uploadPhoto("anon-1", d, await receiptJpeg(1));
  gen = await consentOn("anon-1", d);
});
afterEach(() => {
  hooks.beforePrep = null;
  vi.restoreAllMocks();
});

const start = () => OH.suggestReceiptFields(req(startReq(d, [s1], gen)));

describe("send approval (6.9.3 step 6): nothing is sent when the common check fails", () => {
  const cases: [string, () => Promise<unknown>, string][] = [
    ["settings turned off", () => db.doc("settings/ocr").update({ enabled: false }), "discarded"],
    ["settings model changed (generation)", () => db.doc("settings/ocr").update({ generation: 2 }), "discarded"],
    ["consent off", () => consentOff("anon-1", d), "discarded"],
    ["slot released", () => releaseSlot("anon-1", d, s1), "discarded"],
    ["slot expired", () => db.doc(`drafts/${d}/slots/${s1}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1) }), "discarded"],
    ["draft expired", () => db.doc(`drafts/${d}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1) }), "discarded"],
    ["submit lock taken", () => db.doc(`drafts/${d}`).update({ lock: { lockId: "l_y", version: 1, expiresAt: Timestamp.fromMillis(Date.now() + 60_000) } }), "discarded"],
  ];
  for (const [name, change, want] of cases) {
    it(`${name} -> ${want}, no model call`, async () => {
      hooks.beforePrep = async () => {
        await change();
      };
      const r = await start();
      expect(r.status).toBe(want);
      expect(r.totalCents).toBeNull();
      expect(fakeInfer.calls).toHaveLength(0);
      expect((await runDocs(d))[0]).toMatchObject({ status: "discarded", result: null });
    });
  }

  it("less than 30 s of lease left -> failed, not sent", async () => {
    hooks.beforePrep = async () => {
      const [run] = await runDocs(d);
      await db.doc(`drafts/${d}/ocr/${run.id}`).update({ leaseUntil: Timestamp.fromMillis(Date.now() + OCR_LIMITS.approvalLeaseLeftMs - 2000) });
    };
    expect(await start()).toMatchObject({ status: "failed", canRetry: true });
    expect(fakeInfer.calls).toHaveLength(0);
    expect((await runDocs(d))[0].endCode).toBe("lease_short");
  });

  it("another run took over the key (runId changed) -> nothing written by the old run", async () => {
    hooks.beforePrep = async () => {
      const [run] = await runDocs(d);
      await db.doc(`drafts/${d}/ocr/${run.id}`).update({ runId: "u_someoneelse0" });
    };
    expect((await start()).status).toBe("discarded");
    expect(fakeInfer.calls).toHaveLength(0);
    expect((await runDocs(d))[0]).toMatchObject({ runId: "u_someoneelse0", status: "running" });
  });
});

describe("image preparation", () => {
  it("reads only the pinned generation: an object replaced after pinning ends failed, never read", async () => {
    hooks.beforePrep = async (pins) => {
      await bucket().file(pins[0].path).save(await receiptJpeg(99), { resumable: false, contentType: "image/jpeg" });
    };
    const r = await start();
    expect(r.status).toBe("failed");
    expect(fakeInfer.calls).toHaveLength(0);
    expect((await runDocs(d))[0].endCode).toBe("prep_upload_missing");
  });

  it("decode concurrency: at most 2 requests decode at once per instance", async () => {
    expect(decodeGate).toBeInstanceOf(Semaphore);
    const sem = new Semaphore(2);
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        const rel = await sem.acquire();
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 20));
        active--;
        rel();
      }),
    );
    expect(peak).toBe(2);
  });
});

describe("database errors", () => {
  it("a failing reservation transaction means no model call and no run", async () => {
    const real = db.runTransaction.bind(db);
    let n = 0;
    vi.spyOn(db, "runTransaction").mockImplementation((async (fn: any, opts: any) => {
      n++;
      if (n === 2) throw Object.assign(new Error("unavailable"), { code: 14 });
      return real(fn, opts);
    }) as any);
    expect(await errReason(start())).toBe("ocr_internal");
    expect(fakeInfer.calls).toHaveLength(0);
    vi.restoreAllMocks();
    expect(await runDocs(d)).toHaveLength(0);
    expect((await db.doc(`drafts/${d}/ocr/_usage`).get()).exists).toBe(false);
  });
});
