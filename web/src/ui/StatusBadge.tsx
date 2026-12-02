// Status pill: 13px/600, colored by tone, always with the status text (never color alone).
import type { ReactNode } from "react";
import type { ClaimStatus } from "@shared/constants";
import { CLAIM_STATUS_LABEL, CLAIM_STATUS_TONE, type StatusTone } from "./status";

/** Claim status badge. */
export function StatusBadge({ status }: { status: ClaimStatus }) {
  return <Badge tone={CLAIM_STATUS_TONE[status]}>{CLAIM_STATUS_LABEL[status] ?? status}</Badge>;
}

/** Generic badge with a tone (e.g. duplicate check states). */
export function Badge({ tone = "cancelled", children }: { tone?: StatusTone; children: ReactNode }) {
  return <span className={`ui-badge ${tone}`}>{children}</span>;
}
