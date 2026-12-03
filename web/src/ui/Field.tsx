// Labeled form field (design 8.3.3 Field). Wraps ONE control element (input/select/textarea) and wires
// id, aria-describedby (hint + error), aria-invalid and required onto it.
//   <Field label="메모" optional hint="..."><input value=... onChange=... /></Field>
//   <Field label="전화" required error={errors.phone}><input type="tel" ... /></Field>
// `optional` adds the "(선택)" suffix; `required` sets the native required attribute (no asterisk is shown).
import { cloneElement, isValidElement, useId, type ReactElement, type ReactNode } from "react";
import { Icon } from "./icons";
import { useT } from "../i18n";

interface FieldProps {
  label: ReactNode;
  /** Adds " (선택)" after the label (only on fields that may be left empty). */
  optional?: boolean;
  /** Sets `required` on the control. */
  required?: boolean;
  hint?: ReactNode;
  /** Error text: shown in red with an icon, linked by aria-describedby, announced politely. */
  error?: ReactNode;
  /** Control id; defaults to the child's id or a generated one. */
  id?: string;
  className?: string;
  children: ReactElement<Record<string, unknown>>;
}

export function Field({ label, optional, required, hint, error, id, className, children }: FieldProps) {
  const t = useT();
  const auto = useId();
  const childProps = isValidElement(children) ? children.props : {};
  const controlId = id ?? (childProps.id as string | undefined) ?? `f${auto}`;
  const hintId = hint ? `${controlId}-hint` : undefined;
  const errorId = `${controlId}-err`;
  const describedBy = [childProps["aria-describedby"] as string | undefined, hintId, error ? errorId : undefined]
    .filter(Boolean)
    .join(" ") || undefined;
  const control = cloneElement(children, {
    id: controlId,
    "aria-describedby": describedBy,
    "aria-invalid": error ? true : (childProps["aria-invalid"] as boolean | undefined),
    required: required ?? (childProps.required as boolean | undefined),
  });
  return (
    <div className={className ? `ui-field ${className}` : "ui-field"}>
      <label htmlFor={controlId}>
        {label}
        {optional ? <span className="ui-optional"> {t("kit.optional")}</span> : null}
      </label>
      {control}
      {hint ? <p className="ui-field-hint" id={hintId}>{hint}</p> : null}
      <div aria-live="polite">
        {error ? (
          <p className="ui-field-error" id={errorId}>
            <Icon name="info" />
            <span>{error}</span>
          </p>
        ) : null}
      </div>
    </div>
  );
}
