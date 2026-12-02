// Local blocklist of common / leaked passwords (design 8.3.0 I5, 9.5 3, 17 A5). Checked only in this process:
// the password is never sent anywhere. The list is built once, on the first check (not at cold start).
import { BLOCKLIST_DATA } from "./passwordBlocklistData";

/** App-specific additions (church / account words) on top of the public list. Lowercase. */
const EXTRA = [
  "password12", "password123", "password1234", "1234567890", "0123456789", "qwertyuiop", "1q2w3e4r5t",
  "qwerty1234", "iloveyou12", "abcdefghij", "abcd123456", "aaaaaaaaaa", "1111111111", "0000000000",
  "passw0rd12", "welcome123", "changeme12", "letmein123", "jesus12345", "church1234", "kepc123456",
  "admin12345", "finance123", "abc1234567", "qwer123456", "asdf123456", "zxcvbnm123", "1qaz2wsx3edc",
  "123456", "1234567", "12345678", "123456789", "654321", "123123", "111111", "000000", "121212", "112233",
  "password", "passw0rd", "password1", "qwerty", "qwerty1", "qwerty12", "qwerty123", "abc123", "abc1234",
  "abcd1234", "a12345", "1q2w3e", "1q2w3e4r", "1qaz2wsx", "qwer1234", "asdf1234", "iloveyou", "letmein",
  "welcome", "welcome1", "admin1", "admin123", "admin1234", "church", "church1", "church12", "church123",
  "jesus1", "jesus123", "kepc123", "kepc1234", "finance", "changeme", "monkey", "dragon", "sunshine",
  "kepc12", "kepc2024", "kepc2025", "kepc2026", "church2024", "church2025", "church2026", "jesus2024",
  "jesus2025", "jesus2026", "amen123", "amen1234", "hallelujah", "halleluja", "godislove", "jesuslove",
  "ilovejesus", "jesuschrist", "praisegod", "blessed", "blessed1", "blessed123", "faith1", "faith123",
  "grace1", "grace123", "emmanuel", "immanuel", "shalom", "shalom1", "hosanna", "gospel", "worship",
  "pastor", "pastor1", "pastor123", "deacon", "elder1", "treasurer", "offering", "tithe1", "bible1",
  "bible123", "kepc1", "kepckepc", "finance1", "finance12", "expense", "expense1", "claims", "claims1",
  "sarang", "sarang1", "saranghae", "saranghae1", "jumin1", "hangul", "korea1", "korea123", "seoul1",
  "seoul123", "qwer1234!", "1q2w3e4r!", "1q2w3e4r5t!",
];

let set: Set<string> | null = null;

function blocklist(): Set<string> {
  if (!set) {
    set = new Set(BLOCKLIST_DATA.split("\n"));
    for (const p of EXTRA) set.add(p);
  }
  return set;
}

/** True if the password (compared lowercase) is on the local common/leaked list. */
export function isBlockedPassword(pw: string): boolean {
  return blocklist().has(pw.toLowerCase());
}

/** Number of entries (for tests and the operator check). */
export function blocklistSize(): number {
  return blocklist().size;
}
