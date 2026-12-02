// Pick one of two or three options as big tiles (design 8.3.3 ChoiceTiles). Native radios inside a fieldset,
// so arrow keys and screen readers work; the whole tile is the click target.
import { useId, type ReactNode } from "react";

export interface Choice<V extends string> {
  value: V;
  label: ReactNode;
  hint?: ReactNode;
  disabled?: boolean;
}

interface ChoiceTilesProps<V extends string> {
  legend: ReactNode;
  value: V | null;
  options: Choice<V>[];
  onChange: (value: V) => void;
  /** Radio group name; generated when omitted. */
  name?: string;
  required?: boolean;
  className?: string;
}

export function ChoiceTiles<V extends string>({ legend, value, options, onChange, name, required, className }: ChoiceTilesProps<V>) {
  const auto = useId();
  const group = name ?? `c${auto}`;
  return (
    <fieldset className={className ? `ui-choices ${className}` : "ui-choices"}>
      <legend>{legend}</legend>
      <div className="ui-choices-grid">
        {options.map((o) => (
          <label key={o.value} className="ui-choice">
            <input
              type="radio" name={group} value={o.value} checked={value === o.value} disabled={o.disabled}
              required={required} onChange={() => onChange(o.value)}
            />
            <span className="ui-choice-text">
              <span>{o.label}</span>
              {o.hint ? <span className="ui-choice-hint">{o.hint}</span> : null}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
