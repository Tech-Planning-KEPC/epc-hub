// Buttons (design 8.3.3 Button). Variants: primary (blue, 52px, full width on phones), secondary (white,
// 1px line), text (no background), danger (red text secondary), danger-solid (red background; only for the
// last irreversible confirmation). `busy` shows a spinner + "처리 중…" and disables the button.
import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { Link, type LinkProps } from "react-router-dom";
import { Spinner } from "./Spinner";
import { useT } from "../i18n";

export type ButtonVariant = "primary" | "secondary" | "text" | "danger" | "danger-solid";

interface StyleOpts {
  variant?: ButtonVariant;
  /** Full width: "phone" (default for primary) = only < 640px, true = always, false = never. */
  block?: boolean | "phone";
  /** "lg" = 60px (home screen main button). */
  size?: "md" | "lg";
  className?: string;
}

/** Class string for a button-looking element (also for <Link> and <a>). */
export function buttonClass({ variant = "secondary", block, size, className }: StyleOpts = {}): string {
  const v = { primary: "primary big", secondary: "big", text: "text", danger: "danger-text big", "danger-solid": "danger big" }[variant];
  const b = block ?? (variant === "primary" ? "phone" : false);
  return ["btn", v, b === true ? "block" : b === "phone" ? "block-phone" : "", size === "lg" ? "xl" : "", className ?? ""]
    .filter(Boolean)
    .join(" ");
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement>, StyleOpts {
  busy?: boolean;
  busyLabel?: string;
  icon?: ReactNode;
  ref?: Ref<HTMLButtonElement>;
}

/** <button> with the design styles. type defaults to "button". */
export function Button({ variant, block, size, className, busy, busyLabel, icon, children, disabled, type = "button", ...rest }: ButtonProps) {
  const t = useT();
  return (
    <button
      {...rest}
      type={type}
      className={buttonClass({ variant, block, size, className })}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
    >
      {busy ? <><Spinner className="ui-btn-spinner" />{busyLabel ?? t("kit.busy")}</> : <>{icon}{children}</>}
    </button>
  );
}

/** Router <Link> styled as a button (navigation that looks like an action). */
export function LinkButton({ variant, block, size, className, ...rest }: LinkProps & StyleOpts) {
  return <Link {...rest} className={buttonClass({ variant, block, size, className })} />;
}
