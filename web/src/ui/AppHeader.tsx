// Church logo and the logo header row (design 8.0, 8.3.3 AppHeader).
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useT } from "../i18n";
import { LanguageToggle } from "./LanguageToggle";

export const CHURCH_NAME = "임마누엘장로교회";
/** aria-label of a logo link that goes to the home screen (8.0 F5). */
export const LOGO_LABEL_HOME = "임마누엘장로교회 지출 청구 첫 화면";
/** aria-label of a staff logo link that goes to 결재 대기 (8.0 F5). */
export const LOGO_LABEL_QUEUE = "결재 대기로 가기";
/** aria-label of the admin logo link (goes to 관리자 홈). */
export const LOGO_LABEL_ADMIN = "관리자 홈으로 가기";

const LOGO_SRC = "/brand/church-logo.png";
const MARK_SRC = "/brand/church-mark.png";

/** The church logo image; `markBelow` swaps to the square mark at or below that width (px). Height comes from
 *  the surrounding CSS (.ui-header, .topbar, ...). With `linkTo` it becomes a link named by `linkLabel`
 *  (default: the home-screen label), with a 44px touch area; otherwise the image alt is the church name. */
export function ChurchLogo({ linkTo, linkLabel, markBelow }: { linkTo?: string; linkLabel?: string; markBelow?: number }) {
  const t = useT();
  const img = (
    <picture>
      {markBelow ? <source media={`(max-width: ${markBelow}px)`} srcSet={MARK_SRC} /> : null}
      <img className="ui-logo" src={LOGO_SRC} alt={linkTo ? "" : CHURCH_NAME} decoding="async" />
    </picture>
  );
  if (!linkTo) return img;
  return (
    <Link className="ui-logo-link" to={linkTo} aria-label={linkLabel ?? t("kit.logoHome")}>
      {img}
    </Link>
  );
}

type AppHeaderProps =
  /** Claimant screens: logo 32px top-left in a 48px white row (language toggle at the right end, 8.3.7).
   *  Omit `linkTo` on 작성·수정 screens. */
  | { variant?: "claimant"; linkTo?: string; linkLabel?: string; end?: ReactNode }
  /** Home: big centered logo (56px), not a link; the language toggle sits in the top right corner. */
  | { variant: "home" }
  /** Login / register / password screens: centered 44px logo linking home, then the subtitle line. */
  | { variant: "login"; linkTo?: string; linkLabel?: string; subtitle?: ReactNode };

/** Logo header row. See the variants above. */
export function AppHeader(props: AppHeaderProps) {
  if (props.variant === "home") {
    return (
      <header className="ui-header-center home">
        <LanguageToggle className="corner" />
        <ChurchLogo />
      </header>
    );
  }
  if (props.variant === "login") {
    return (
      <header className="ui-header-center login">
        <ChurchLogo linkTo={props.linkTo ?? "/"} linkLabel={props.linkLabel} />
        <p className="ui-header-subtitle">{props.subtitle ?? "지출 청구 · 결재"}</p>
      </header>
    );
  }
  return (
    <header className="ui-header">
      <div className="ui-header-inner">
        <ChurchLogo linkTo={props.linkTo} linkLabel={props.linkLabel} />
        <div className="ui-header-end">
          {props.end}
          <LanguageToggle />
        </div>
      </div>
    </header>
  );
}
