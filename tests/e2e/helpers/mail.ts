// Mail in the emulator: MAIL_MODE=sandbox and no sender is configured, so jobs stay queued/retry and nothing is
// sent. Tests read what the mail WOULD contain: codes from mailEvents.data.code, and links by rendering the
// queued mailJob with the real mail module (functions/lib/mail/send.renderJob), which mints the signed links.
import { db, fnLib, waitFor } from "./admin";

/** Latest 6-digit claimant email code sent to `email` after `since` (ms). */
export async function claimantEmailCode(email: string, since: number): Promise<string> {
  const addr = email.trim().toLowerCase();
  return waitFor(`email code for ${addr}`, async () => {
    const q = await db.collection("mailEvents").where("type", "==", "claimant_email_code").get();
    const hits = q.docs
      .map((d) => d.data())
      .filter((e) => (e.to ?? []).some((t: any) => String(t.email).toLowerCase() === addr) && e.data?.code)
      .filter((e) => (e.createdAt?.toMillis?.() ?? 0) >= since - 2000)
      .sort((a, b) => b.createdAt.toMillis() - a.createdAt.toMillis());
    return hits[0]?.data.code as string | undefined;
  });
}

export interface Mail {
  jobId: string;
  type: string;
  address: string;
  subject: string;
  text: string;
  links: string[];
}

/** Render the mail of type `type` for `claimId` (role `to`), optionally to one address. Waits until expanded. */
export async function readMail(opts: { type: string; claimId?: string; paymentId?: string; address?: string; after?: number }): Promise<Mail> {
  const { renderJob } = fnLib("mail/send.js");
  const { getMailSettings } = fnLib("mail/config.js");
  const job = await waitFor(`mailJob ${opts.type} ${opts.claimId ?? opts.paymentId ?? ""}`, async () => {
    let q = db.collection("mailJobs").where("type", "==", opts.type);
    if (opts.claimId) q = q.where("claimId", "==", opts.claimId);
    if (opts.paymentId) q = q.where("paymentId", "==", opts.paymentId);
    const snap = await q.get();
    const docs = snap.docs
      .filter((d) => d.get("role") === "to" && (!opts.address || d.get("address") === opts.address.toLowerCase()))
      .filter((d) => !opts.after || (d.get("createdAt")?.toMillis?.() ?? Date.now()) >= opts.after - 2000)
      .sort((a, b) => (b.get("createdAt")?.toMillis?.() ?? 0) - (a.get("createdAt")?.toMillis?.() ?? 0));
    return docs[0];
  });
  const j = job.data()!;
  const [ev, claim, payment, mail] = await Promise.all([
    db.doc(`mailEvents/${j.eventId}`).get(),
    j.claimId ? db.doc(`claims/${j.claimId}`).get() : null,
    j.paymentId ? db.doc(`payments/${j.paymentId}`).get() : null,
    getMailSettings(),
  ]);
  const r = await renderJob(j, { event: ev.data(), claim: claim?.data() ?? null, payment: payment?.data() ?? null, mail });
  if (!r) throw new Error(`mail ${opts.type} did not render`);
  const links = [...String(r.text).matchAll(/https?:\/\/\S+/g)].map((m) => m[0]);
  return { jobId: job.id, type: j.type, address: j.address, subject: r.subject, text: r.text, links };
}

/** The first link in a rendered mail whose path starts with `path` (e.g. /claim/view). */
export function linkTo(mail: Mail, path: string): string {
  const l = mail.links.find((u) => new URL(u).pathname === path);
  if (!l) throw new Error(`no ${path} link in mail ${mail.type}:\n${mail.text}`);
  return l;
}
