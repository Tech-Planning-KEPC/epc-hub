// Shown when a staff login is active in this browser: claimant screens need an anonymous session.
import { signOut } from "firebase/auth";
import { auth } from "../../../lib/firebase";

export function StaffNotice() {
  return (
    <div className="card stack">
      <strong>직책 계정으로 로그인되어 있습니다.</strong>
      <button className="btn" onClick={() => void signOut(auth).then(() => window.location.reload())}>
        로그아웃하고 계속하기
      </button>
    </div>
  );
}
