import type { Config } from "./config.ts";
import { html, page, privateHeaders, type Html } from "./html.ts";
import { checkPassword, clearedCookie, isSignedIn, MIN_PASSWORD, sessionCookie } from "./session.ts";
import { neededFields, type Conversation, type Lead, type Media, type Message } from "./types.ts";

export interface LeadsEnv {
  DB: D1Database;
  LEADS_PASSWORD?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
}

const STATUSES = { new: "New", called_back: "Called back", done: "Done" } as const;
const FIELD_LABELS = { name: "Name", address: "Address", problem: "Problem", urgency: "Urgency", callback_time: "Best time to call back" } as const;
const PAGE_SIZE = 50;

type Row = Lead & Conversation;
const isUrgent = (r: Row) => !!(r.danger_at || r.emergency_at);
const shownPhone = (p: string) => p.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3");

/** The owner's private page, at /leads. */
export async function handleLeadsPage(request: Request, env: LeadsEnv, config: Config): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  const password = env.LEADS_PASSWORD ?? "";
  const business = config.businessName;
  if (password.length < MIN_PASSWORD) {
    console.error(`LEADS_PASSWORD must be set and at least ${MIN_PASSWORD} characters`);
    return page("Not set up", html`<main class="login"><h1>Not set up yet</h1><p>This page needs a password before it can open.</p></main>`, { business, status: 503 });
  }
  const go = (to: string, cookie?: string) =>
    new Response(null, { status: 303, headers: { ...privateHeaders, location: to, ...(cookie && { "set-cookie": cookie }) } });
  const time = (t: number) =>
    new Date(t).toLocaleString("en-US", { timeZone: config.timeZone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

  if (request.method === "POST") {
    // Forms on other websites can't act for a signed-in owner.
    if (request.headers.get("origin") !== url.origin) return new Response("Forbidden", { status: 403 });
  } else if (request.method !== "GET") return new Response("Not allowed", { status: 405 });

  const login = (message = "", status = 200) => page(`Sign in to ${business}`, html`<main class="login"><h1>${business}</h1><p class="dim">Sign in to see your leads.</p>
    ${message && html`<p class="error" role="alert">${message}</p>`}
    <form method="post" action="/leads/login"><label>Password<input type="password" name="password" autocomplete="current-password" required autofocus></label>
    <button class="main">Sign in</button></form></main>`, { business, status });

  if (pathname === "/leads/login" && request.method === "POST") {
    const given = String((await request.formData()).get("password") ?? "");
    const result = await checkPassword(env.DB, request.headers.get("cf-connecting-ip") ?? "local", given, password);
    if (result === "wait") return login("Too many tries. Wait 15 minutes and try again.", 429);
    if (result === "wrong") return login("That password isn't right.", 401);
    return go("/leads", await sessionCookie(password, url.protocol === "https:"));
  }
  if (!(await isSignedIn(request, password))) return pathname === "/leads" || pathname === "/leads/login" ? login() : go("/leads");
  if (pathname === "/leads/logout" && request.method === "POST") return go("/leads", clearedCookie);

  const statusChange = /^\/leads\/(\d+)\/status$/.exec(pathname);
  if (statusChange && request.method === "POST") {
    const status = String((await request.formData()).get("status"));
    if (!Object.hasOwn(STATUSES, status)) return new Response("Unknown status", { status: 400 });
    await env.DB.prepare("UPDATE leads SET status = ? WHERE conversation_id = ?").bind(status, statusChange[1]).run();
    return go(`/leads/${statusChange[1]}`);
  }
  if (request.method === "GET") {
    if (pathname === "/leads") return list(url);
    if (pathname === "/leads/login") return go("/leads");
    const media = /^\/leads\/(\d+)\/media\/(\d+)\/(\d)$/.exec(pathname);
    if (media) return showMedia(env, media[1]!, media[2]!, Number(media[3]));
    const lead = /^\/leads\/(\d+)$/.exec(pathname);
    if (lead) return detail(lead[1]!);
  }
  return notFound();

  function notFound() {
    return page("Not found", html`<main><h1>Not found</h1><p><a href="/leads">Back to all leads</a></p></main>`, { signedIn: true, business, status: 404 });
  }

  async function list(url: URL): Promise<Response> {
    const views = {
      new: ["New", "l.kind IN ('job','existing_customer') AND l.status = 'new'"],
      called_back: ["Called back", "l.kind IN ('job','existing_customer') AND l.status = 'called_back'"],
      done: ["Done", "l.kind IN ('job','existing_customer') AND l.status = 'done'"],
      missed: ["No reply", null],
      other: ["Not jobs", "l.kind NOT IN ('job','existing_customer')"],
    } as const;
    const asked = url.searchParams.get("view") ?? "new";
    const view = (Object.hasOwn(views, asked) ? asked : "new") as keyof typeof views;
    const before = Number(url.searchParams.get("before")) || Number.MAX_SAFE_INTEGER;
    const filter = views[view][1];

    let items: Html[], older: number | null = null;
    if (filter) {
      const { results } = await env.DB.prepare(
        `SELECT l.*, c.* FROM leads l JOIN conversations c ON c.id = l.conversation_id
         WHERE ${filter} AND c.id < ? AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.direction = 'in')
         ORDER BY c.id DESC LIMIT ?`,
      ).bind(before, PAGE_SIZE + 1).all<Row>();
      if (results.length > PAGE_SIZE) older = results[PAGE_SIZE - 1]!.id;
      items = results.slice(0, PAGE_SIZE).map((r) => html`<li class="${isUrgent(r) ? "urgent" : ""}"><div>
        <h3><a href="/leads/${r.id}">${r.name ?? shownPhone(r.customer_phone)}</a> ${urgentTag(r)}</h3>
        <p>${r.problem ?? "No details yet"}</p><p class="dim">${[r.address, time(r.last_activity_at)].filter(Boolean).join(", ")}</p></div>${callButton(r.customer_phone)}</li>`);
    } else {
      // Callers who never texted back, or who can't be texted. One line per number.
      const { results } = await env.DB.prepare(
        `SELECT customer_phone, MAX(created_at) AS last, COUNT(*) AS calls, MAX(id) AS id, MAX(outcome = 'opted_out') AS opted_out FROM calls k
         WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = k.conversation_id AND m.direction = 'in')
         GROUP BY customer_phone HAVING MAX(id) < ? ORDER BY MAX(id) DESC LIMIT ?`,
      ).bind(before, PAGE_SIZE + 1).all<{ customer_phone: string; last: number; calls: number; id: number; opted_out: number }>();
      if (results.length > PAGE_SIZE) older = results[PAGE_SIZE - 1]!.id;
      items = results.slice(0, PAGE_SIZE).map((r) => html`<li><div><h3>${shownPhone(r.customer_phone)}</h3>
        <p>${r.calls === 1 ? "Called once" : `Called ${r.calls} times`}${r.opted_out ? ". Opted out of texts" : ""}</p><p class="dim">${time(r.last)}</p></div>${callButton(r.customer_phone)}</li>`);
    }
    const empty = {
      new: "No new leads. When someone replies to a missed-call text, they'll show up here.", called_back: "Nobody is marked as called back.",
      done: "No finished leads yet.", missed: "Every caller has texted back.", other: "No wrong numbers, sales pitches or abusive texts.",
    }[view];
    return page(`Leads for ${business}`, html`<main><h1>Leads</h1>
      <nav aria-label="Filter leads">${Object.entries(views).map(([key, [label]]) => html`<a href="/leads?view=${key}"${key === view && html` aria-current="page"`}>${label}</a>`)}</nav>
      ${items.length ? html`<ul class="list">${items}</ul>` : html`<p class="dim">${empty}</p>`}
      ${older !== null && html`<p><a class="btn" href="/leads?view=${view}&before=${older}">Show older</a></p>`}</main>`, { signedIn: true, business });
  }

  async function detail(id: string): Promise<Response> {
    const r = await env.DB.prepare("SELECT l.*, c.* FROM leads l JOIN conversations c ON c.id = l.conversation_id WHERE c.id = ?").bind(id).first<Row>();
    if (!r) return notFound();
    const { results: messages } = await env.DB.prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY id")
      .bind(id).all<Message & { created_at: number }>();
    const needed = neededFields(r.kind);
    const fields = (["problem", "name", "address", "urgency", "callback_time"] as const).filter((f) => needed.includes(f) || r[f]);
    const title = r.name ?? shownPhone(r.customer_phone);
    return page(title, html`<main><p><a href="/leads?view=${r.kind === "job" || r.kind === "existing_customer" ? r.status : "other"}">Back to leads</a></p>
      <h1>${title} ${urgentTag(r)}</h1><p class="dim">${shownPhone(r.customer_phone)}, ${time(r.created_at)}${r.state === "opted_out" ? ". Opted out of texts, so call instead" : ""}</p>
      <div class="row">${callButton(r.customer_phone)}</div>
      <form method="post" action="/leads/${id}/status" class="row" aria-label="Status">${Object.entries(STATUSES).map(([key, label]) =>
        html`<button name="status" value="${key}" class="${key === r.status ? "main" : ""}" aria-pressed="${key === r.status ? "true" : "false"}">${label}</button>`)}</form>
      <dl>${fields.map((f) => html`<div><dt>${FIELD_LABELS[f]}</dt><dd class="${r[f] ? "" : "dim"}">${r[f] ?? "Missing"}</dd></div>`)}
      ${r.owner_note && html`<div><dt>Note</dt><dd>${r.owner_note}</dd></div>`}</dl>
      <h2>Conversation</h2><ul class="chat">${messages.map((m) => html`<li class="${m.direction === "out" ? "me" : ""}"><small>${m.direction === "in" ? "Customer" : "Assistant"}, ${time(m.created_at)}</small>${m.body}${
        (JSON.parse(m.media) as Media[]).map(({ contentType }, i) => contentType.startsWith("image/")
          ? html`<img src="/leads/${id}/media/${m.id}/${i}" alt="Photo from the customer" loading="lazy">`
          : html` <a href="/leads/${id}/media/${m.id}/${i}">Download attachment</a>`)}</li>`)}</ul></main>`, { signedIn: true, business });
  }
}

const urgentTag = (r: Row) => r.danger_at ? html`<span class="tag alarm">Danger</span>` : r.emergency_at ? html`<span class="tag alarm">Emergency</span>` : null;
const callButton = (phone: string) => html`<a class="btn main" href="tel:${phone}" aria-label="Call ${shownPhone(phone)}">Call</a>`;

/** Photos stay private at Twilio, so the app fetches them for the signed-in owner. */
async function showMedia(env: LeadsEnv, conversationId: string, messageId: string, index: number): Promise<Response> {
  const missing = new Response("Not found", { status: 404, headers: privateHeaders });
  const row = await env.DB.prepare("SELECT media FROM messages WHERE id = ? AND conversation_id = ?").bind(messageId, conversationId).first<{ media: string }>();
  const item = (JSON.parse(row?.media ?? "[]") as Media[])[index];
  const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token } = env;
  // The Twilio login is only ever sent to Twilio.
  if (!item || !sid || !token || !item.url.startsWith(`https://api.twilio.com/2010-04-01/Accounts/${sid}/`)) return missing;
  let file = await fetch(item.url, { headers: { authorization: `Basic ${btoa(`${sid}:${token}`)}` }, redirect: "manual" });
  const next = file.headers.get("location");
  if (next && file.status >= 300 && file.status < 400) file = await fetch(new URL(next, item.url)); // Twilio's file storage, no login needed.
  if (!file.ok) return missing;
  const isPhoto = /^image\/(jpeg|png|gif|webp)$/.test(item.contentType);
  return new Response(file.body, { headers: {
    ...privateHeaders,
    "content-type": isPhoto ? item.contentType : "application/octet-stream",
    ...(!isPhoto && { "content-disposition": "attachment" }),
    "content-security-policy": "default-src 'none'; sandbox",
  } });
}
