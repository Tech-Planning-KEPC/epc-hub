// Six-step progress (부장·위원장·재정부·수표 준비·수표 발송·완료). Read as "6단계 중 N단계: <label>".
import type { ClaimStatus } from "@shared/constants";
import { Icon } from "./icons";
import { CLAIM_STATUS_LABEL, STEP_NAMES, stepIndexForStatus, stepsAriaText } from "./status";

/** Pass a claim `status` (rejected/cancelled render nothing), or `current` (0–5) + `label`. */
export function Steps(props: { status: ClaimStatus } | { current: number; label: string }) {
  const current = "status" in props ? stepIndexForStatus(props.status) : props.current;
  if (current == null) return null;
  const label = "status" in props ? CLAIM_STATUS_LABEL[props.status] : props.label;
  const finished = current === STEP_NAMES.length - 1 && "status" in props && props.status === "deposited";
  return (
    <div className="ui-steps">
      <p className="sr-only">{stepsAriaText(current, label)}</p>
      <ol aria-hidden="true">
        {STEP_NAMES.map((name, i) => {
          const state = i < current || (finished && i === current) ? "done" : i === current ? "current" : "todo";
          return (
            <li key={name} className={`ui-step ${state}${i === current ? " is-now" : ""}`}>
              <span className="ui-step-dot">{state === "done" ? <Icon name="check" /> : null}</span>
              <span className="ui-step-name">{name}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
