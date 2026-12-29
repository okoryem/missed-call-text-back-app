class Html {
  readonly value: string;
  constructor(value: string) { this.value = value; }
}
export type { Html };
type Part = string | number | null | undefined | false | Html | Part[];

const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const render = (p: Part): string =>
  p instanceof Html ? p.value : Array.isArray(p) ? p.map(render).join("") : p === null || p === undefined || p === false ? "" : escape(String(p));

/** Everything put into the template is escaped, so a customer's text can never become part of the page. */
export const html = (strings: TemplateStringsArray, ...parts: Part[]) =>
  new Html(strings.reduce((out, s, i) => out + render(parts[i - 1]) + s));

const STYLE = `
:root{color-scheme:light dark;--bg:light-dark(#eef1f0,#14191a);--card:light-dark(#fff,#1d2425);--ink:light-dark(#18211f,#e8edeb);--dim:light-dark(#566360,#9aa8a4);--line:light-dark(#d5dcda,#323c3d);--in:light-dark(#e6ebe9,#2c3637);--accent:light-dark(#0b6b57,#4cc3a5);--on:light-dark(#fff,#0c1a16);--alarm:light-dark(#b3261e,#ff8a80);--alarm-bg:light-dark(#fdeceb,#3a2221)}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}
a{color:var(--accent)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
header{background:var(--card);border-bottom:1px solid var(--line)}
header>div,main{max-width:820px;margin:auto;padding:12px 16px}
header>div{display:flex;justify-content:space-between;align-items:center;gap:12px}
header a{font-weight:650;color:inherit;text-decoration:none}
main{padding-block:20px 60px}
h1{font-size:28px;line-height:1.15;margin:0 0 4px}h2{font-size:19px;margin:32px 0 10px}p{margin:0 0 12px}
.dim{color:var(--dim)}
button,.btn{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:8px 16px;border:1px solid var(--line);border-radius:9px;background:var(--card);color:var(--ink);font:inherit;text-decoration:none;cursor:pointer}
button:hover,.btn:hover{border-color:var(--accent)}
.main{background:var(--accent);border-color:var(--accent);color:var(--on);font-weight:650}
input{display:block;width:100%;min-height:46px;margin:6px 0 14px;padding:8px 12px;border:1px solid var(--line);border-radius:9px;background:var(--bg);color:inherit;font:inherit}
nav{display:flex;flex-wrap:wrap;gap:4px 18px;margin:14px 0;border-bottom:1px solid var(--line)}
nav a{padding:10px 0;color:var(--dim);text-decoration:none;border-bottom:3px solid transparent;margin-bottom:-1px}
nav a[aria-current]{color:var(--ink);font-weight:650;border-color:var(--accent)}
ul{list-style:none;margin:0;padding:0}
.list>li{display:flex;flex-wrap:wrap;gap:10px 16px;align-items:center;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin-bottom:10px}
.list>li>div{flex:1 1 260px;overflow-wrap:anywhere}
.list>li.urgent{background:var(--alarm-bg);border-color:var(--alarm)}
.list h3{margin:0;font-size:17px}.list h3 a{color:inherit}
.list p{margin:2px 0 0}
.tag{display:inline-block;padding:1px 9px;border-radius:99px;background:var(--in);font-size:14px;font-weight:600}
.alarm{background:var(--alarm);color:light-dark(#fff,#2a0e0c)}
.row{display:flex;flex-wrap:wrap;gap:10px;margin:16px 0}
dl{display:grid;gap:12px;margin:0;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px}
dt{color:var(--dim);font-size:14px}dd{margin:0;overflow-wrap:anywhere}dd::first-letter{text-transform:uppercase}
.chat{display:flex;flex-direction:column;gap:8px}
.chat li{max-width:82%;padding:9px 13px;border-radius:14px;background:var(--in);white-space:pre-wrap;overflow-wrap:anywhere}
.chat li.me{align-self:flex-end;background:var(--card);border:1px solid var(--line)}
.chat small{display:block;color:var(--dim);font-size:13px}
.chat img{display:block;max-width:100%;border-radius:8px;margin-top:6px}
.error{color:var(--alarm);font-weight:600}
.login{max-width:380px;padding-top:12vh}`;

export async function page(title: string, body: Html, options: { signedIn?: boolean; business: string; status?: number }): Promise<Response> {
  const hash = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(STYLE)))));
  const header = options.signedIn && html`<header><div><a href="/leads">${options.business}</a>
    <form method="post" action="/leads/logout"><button>Sign out</button></form></div></header>`;
  const doc = html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>${new Html(STYLE)}</style></head><body>${header}${body}</body></html>`;
  return new Response(doc.value, {
    status: options.status ?? 200,
    headers: {
      ...privateHeaders,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; style-src 'sha256-${hash}'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    },
  });
}

export const privateHeaders = {
  "cache-control": "no-store", "referrer-policy": "same-origin", "x-content-type-options": "nosniff", "x-robots-tag": "noindex",
};
