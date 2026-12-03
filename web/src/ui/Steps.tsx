// Six-step progress (작성·부장 승인·위원장 승인·재정부 승인·수표 발송·입금 완료), every name shown on every width.
// Read as "6단계 중 N단계: <label>".
import type { ClaimStatus } from "@shared/constants";
import { useT } from "../i18n";
import { Icon } from "./icons";
import { stepIndexForStatus, stepNames, stepsAriaText, statusLabel } from "./status";

/** Pass a claim `status` (rejected/cancelled render nothing), or `current` (0–5) + `label`. */
export function Steps(props: { status: ClaimStatus } | { current: number; label: string }) {
  const t = useT();
  const current = "status" in props ? stepIndexForStatus(props.status) : props.current;
  if (current == null) return null;
  const names = stepNames(t);
  const label = "status" in props ? statusLabel(t, props.status) : props.label;
  const finished = current === names.length - 1 && "status" in props && props.status === "deposited";
  return (
    <div className="ui-steps">
      <p className="sr-only">{stepsAriaText(current, label, t)}</p>
      <ol aria-hidden="true">
        {names.map((name, i) => {
          const state = i < current || (finished && i === current) ? "done" : i === current ? "current" : "todo";
          return (
            <li key={i} className={`ui-step ${state}${i === current ? " is-now" : ""}`}>
              <span className="ui-step-dot">{state === "done" ? <Icon name="check" /> : null}</span>
              <span className="ui-step-name">{name}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
