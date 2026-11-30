// Plain text + simple HTML layout shared by every template (design.md 7.1 참조 표시, 7.2 회신 안내).
export type Block =
  | { p: string }
  | { link: { label: string; url: string } }
  | { kv: [string, string][] }
  | { list: string[] };

export interface Rendered {
  subject: string;
  text: string;
  html: string;
}

export const CC_NOTE = "참조로 보내 드리는 메일입니다.";
export const FOOTER = "이 메일은 자동 발송입니다. 문의는 재정부로 해 주세요.";

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

export function render(subject: string, blocks: Block[], opts: { cc: boolean; churchName: string }): Rendered {
  const all: Block[] = [...(opts.cc ? [{ p: CC_NOTE }] : []), ...blocks];
  const text: string[] = [];
  const html: string[] = [];
  for (const b of all) {
    if ("p" in b) {
      text.push(b.p);
      html.push(`<p>${esc(b.p).replace(/\n/g, "<br>")}</p>`);
    } else if ("link" in b) {
      text.push(`${b.link.label}: ${b.link.url}`);
      html.push(
        `<p><a href="${esc(b.link.url)}" style="display:inline-block;padding:10px 16px;background:#1f5fbf;color:#fff;border-radius:6px;text-decoration:none">${esc(b.link.label)}</a></p>`,
      );
    } else if ("kv" in b) {
      text.push(b.kv.map(([k, v]) => `- ${k}: ${v}`).join("\n"));
      html.push(
        `<table style="border-collapse:collapse">${b.kv
          .map(([k, v]) => `<tr><td style="padding:2px 12px 2px 0;color:#555">${esc(k)}</td><td style="padding:2px 0">${esc(v)}</td></tr>`)
          .join("")}</table>`,
      );
    } else {
      text.push(b.list.map((x) => `- ${x}`).join("\n"));
      html.push(`<ul>${b.list.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`);
    }
  }
  text.push(`--\n${opts.churchName}\n${FOOTER}`);
  html.push(`<hr><p style="color:#777;font-size:13px">${esc(opts.churchName)}<br>${esc(FOOTER)}</p>`);
  return {
    subject: `[${opts.churchName} 지출청구] ${subject}`,
    text: text.join("\n\n"),
    html: `<!doctype html><html><body style="font-family:sans-serif;font-size:15px;line-height:1.6;color:#222">${html.join("\n")}</body></html>`,
  };
}
