import { useRef, useState } from "react";
import { Button, Section, Stack } from "../../ui";
import { DuplicateCompare } from "./DuplicateCompare";
import type { WorkflowClaim } from "./format";

export function OwnDuplicateComparisons({ claim }: { claim: WorkflowClaim }) {
  const [selected, setSelected] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const matches = new Set(claim.duplicateWarnings?.filter((w) => w.kind === "own_strong").map((w) => w.receiptId));
  const receipts = claim.entries.map((entry, index) => ({ entry, index })).filter(({ entry }) => matches.has(entry.receiptId));
  if (claim.status === "cancelled" || !receipts.length) return null;

  return (
    <Section title="본인 중복 의심 영수증">
      <Stack gap="small">
        {receipts.map(({ entry, index }) => (
          <div className="row" key={entry.receiptId}>
            <span>영수증 {index + 1} · {entry.receiptDate} · {entry.merchant ?? "상호 없음"}</span>
            <Button onClick={(event) => {
              trigger.current = event.currentTarget;
              setSelected(entry.receiptId);
            }}>나란히 비교</Button>
          </div>
        ))}
      </Stack>
      {selected && matches.has(selected) && <DuplicateCompare claim={claim} receiptId={selected} onClose={() => {
        setSelected(null);
        trigger.current?.focus();
      }} />}
    </Section>
  );
}
