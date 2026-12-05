import { useEffect, useRef } from "react";
import { receiptCardDomId } from "./formModel";

export interface ClaimFocus {
  receiptId?: string;
  fieldId?: string;
  invalid?: boolean;
}

/** Focus the new screen, or the receipt/field after its kept-mounted form has been revealed. */
export function useClaimStageFocus(stage: string, target: ClaimFocus | null) {
  const main = useRef<HTMLElement>(null);

  useEffect(() => {
    if (stage === "email" || stage === "preparing-form") return;
    const frame = requestAnimationFrame(() => {
      const root = main.current;
      if (!root) return;
      const byId = (id?: string) => id ? document.getElementById(id) : null;
      const candidates = stage === "form"
        ? [byId(target?.fieldId), byId(target?.receiptId && receiptCardDomId(target.receiptId)), byId("claim-return-notice")]
        : [];
      const element = candidates.find((candidate) =>
        candidate && root.contains(candidate) && !candidate.closest("[hidden], :disabled")
      ) ?? root.querySelector<HTMLElement>("h1");
      if (!element) return;
      if (element.tabIndex < 0 && !element.hasAttribute("tabindex")) element.tabIndex = -1;
      element.focus({ preventScroll: true });
      element.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [stage, target]);

  return main;
}
