// Shown when a staff login is active in this browser: claimant screens need an anonymous session.
import { signOut } from "firebase/auth";
import { auth } from "../../../lib/firebase";
import { Button, Notice } from "../../../ui";
import { useT } from "../../../i18n";

export function StaffNotice() {
  const t = useT();
  return (
    <Notice tone="warn" title={t("staff.title")}>
      <Button onClick={() => void signOut(auth).then(() => window.location.reload())}>{t("staff.logout")}</Button>
    </Notice>
  );
}
