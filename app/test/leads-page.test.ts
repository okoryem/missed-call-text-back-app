import { env as rawEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOUR, SECOND } from "../src/config.ts";
import type { Env } from "../src/env.ts";
import worker from "../src/index.ts";
import { CUSTOMER, setup } from "./helpers.ts";

const env = rawEnv as unknown as Env;
const BASE = "https://example.com";
const PASSWORD = "correct horse battery";

async function visit(path: string, options: { cookie?: string; form?: Record<string, string>; origin?: string | null; ip?: string; env?: Env } = {}) {
  const headers = new Headers({ "cf-connecting-ip": options.ip ?? "1.1.1.1" });
  if (options.cookie) headers.set("cookie", options.cookie);
  if (options.form && options.origin !== null) headers.set("origin", options.origin ?? BASE);
  const r = await worker.fetch!(new Request(BASE + path, {
    headers, redirect: "manual", ...(options.form && { method: "POST", body: new URLSearchParams(options.form) }),
  }) as never, options.env ?? env);
  return { status: r.status, headers: r.headers, body: await r.text() };
}
const signIn = async (password = PASSWORD, ip?: string) => visit("/leads/login", { form: { password }, ip });
const cookieFrom = (r: { headers: Headers }) => r.headers.get("set-cookie")!.split(";")[0]!;

let s: Awaited<ReturnType<typeof setup>>;
let cookie: string;
const leadId = async () => (await s.lead())!.conversation_id as number;
beforeEach(async () => { s = await setup(); cookie = cookieFrom(await signIn()); });
afterEach(() => vi.unstubAllGlobals());

describe("signing in", () => {
  it("shows nothing about customers without the password", async () => {
    s.ai({ name: "Secret Sam", problem: "Clogged sink", asking_about: "address", reply: "Address?" });
    await s.text("hi");
    const id = await leadId();
    for (const path of ["/leads", "/leads?view=missed", `/leads/${id}`, `/leads/${id}/media/1/0`, "/leads/zzz"]) {
      for (const bad of [undefined, "session=", `session=9999999999999.${"0".repeat(64)}`]) {
        const r = await visit(path, { cookie: bad });
        expect(r.body).not.toContain("Secret Sam");
        expect(path === "/leads" || path.includes("?") ? r.status : r.headers.get("location")).toBe(path === "/leads" || path.includes("?") ? 200 : "/leads");
      }
    }
    await visit(`/leads/${id}/status`, { form: { status: "done" } });
    expect(await s.lead()).toMatchObject({ status: "new" });
    expect((await visit("/leads", { cookie })).body).toContain("Secret Sam");
  });

  it("rejects a session that is altered, expired, or from an old password", async () => {
    const [time, signature] = cookie.slice("session=".length).split(".") as [string, string];
    const isIn = async (c: string, e?: Env) => (await visit("/leads", { cookie: c, env: e })).body.includes("Sign out");
    expect(await isIn(cookie)).toBe(true);
    expect(await isIn(`session=${Number(time) + 1}.${signature}`)).toBe(false);
    expect(await isIn(cookie, { ...env, LEADS_PASSWORD: "a different password" })).toBe(false);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 24 * HOUR);
    expect(await isIn(cookie)).toBe(false);
    vi.restoreAllMocks();
  });

  it("sets a protected cookie and private headers", async () => {
    const set = (await signIn()).headers.get("set-cookie")!;
    for (const part of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/leads"]) expect(set).toContain(part);
    const { headers } = await visit("/leads", { cookie });
    expect(headers.get("cache-control")).toBe("no-store");
    expect(headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("locks out an address after 10 wrong passwords, even sent at once", async () => {
    const tries = await Promise.all(Array.from({ length: 15 }, () => signIn("wrong password!", "2.2.2.2")));
    expect(tries.filter((r) => r.status === 401)).toHaveLength(10);
    expect((await signIn(PASSWORD, "2.2.2.2")).status).toBe(429);
    expect((await signIn(PASSWORD, "3.3.3.3")).status).toBe(303);
  });

  it("stays shut if the password is missing or too short", async () => {
    for (const LEADS_PASSWORD of [undefined, "", "short"]) {
      expect((await visit("/leads", { cookie, env: { ...env, LEADS_PASSWORD } })).status).toBe(503);
    }
  });

  it("refuses forms sent from other websites", async () => {
    for (const origin of ["https://evil.example", null]) {
      expect((await visit("/leads/login", { form: { password: PASSWORD }, origin })).status).toBe(403);
    }
  });
});

describe("leads", () => {
  const full = { name: "Sam", address: "12 Oak St", problem: "Clogged sink", urgency: "soon" as const, callback_time: "after 5", reply: "Thanks!" };

  it("shows the details, conversation and a tap-to-call button", async () => {
    s.ai({ ...full, address: null, asking_about: "address", reply: "What's the address?" });
    await s.text("sink is clogged");
    const { body } = await visit(`/leads/${await leadId()}`, { cookie });
    for (const text of ["Sam", "Clogged sink", "after 5", "Missing", "sink is clogged", "What&#39;s the address?", `href="tel:${CUSTOMER}"`]) expect(body).toContain(text);
  });

  it("moves a lead between New, Called back and Done, and back to New when something changes", async () => {
    s.ai(full, { ...full, address: "14 Oak St" });
    await s.text("everything");
    const id = await leadId();
    const isListed = async (view: string) => (await visit(`/leads?view=${view}`, { cookie })).body.includes("Clogged sink");
    expect(await isListed("new")).toBe(true);
    for (const status of ["called_back", "done"]) {
      expect((await visit(`/leads/${id}/status`, { cookie, form: { status } })).status).toBe(303);
      expect(await isListed("new")).toBe(false);
      expect(await isListed(status)).toBe(true);
    }
    expect((await visit(`/leads/${id}/status`, { cookie, form: { status: "constructor" } })).status).toBe(400);
    await s.text("sorry, 14 Oak St");
    expect(await isListed("new")).toBe(true);
  });

  it("marks emergencies and danger", async () => {
    s.ai({ ...full, emergency: true });
    await s.text("pipe burst");
    expect((await visit("/leads", { cookie })).body).toContain("Emergency</span>");
    await s.text("now I smell gas");
    expect((await visit("/leads", { cookie })).body).toContain("Danger</span>");
  });

  it("lists callers who never replied, including one who opted out", async () => {
    await s.call();
    expect((await visit("/leads?view=missed", { cookie })).body).toContain("Called once");
    expect((await visit("/leads", { cookie })).body).toContain("No new leads");
    await s.text("STOP");
    await s.wait(25 * HOUR);
    await s.call();
    expect((await visit("/leads?view=missed", { cookie })).body).toContain("Opted out of texts");
  });

  it("keeps wrong numbers apart from real leads", async () => {
    s.ai({ kind: "not_a_lead", reply: "No problem!" });
    await s.text("wrong number");
    expect((await visit("/leads", { cookie })).body).toContain("No new leads");
    expect((await visit("/leads?view=other", { cookie })).body).toContain('class="list"');
  });

  it("shows older leads a page at a time", async () => {
    await env.DB.batch(Array.from({ length: 60 }, (_, i) => [
      env.DB.prepare("INSERT INTO conversations (id, customer_phone, created_at, last_activity_at) VALUES (?, ?, 0, 0)").bind(9000 + i, `+1555555${1000 + i}`),
      env.DB.prepare("INSERT INTO leads (conversation_id, name, updated_at) VALUES (?, ?, 0)").bind(9000 + i, `Person${i}.`),
      env.DB.prepare("INSERT INTO messages (conversation_id, direction, body, created_at) VALUES (?, 'in', 'hi', 0)").bind(9000 + i),
    ]).flat());
    const first = (await visit("/leads", { cookie })).body;
    expect([first.includes("Person59."), first.includes("Person10."), first.includes("Person9.")]).toEqual([true, true, false]);
    const next = /href="(\/leads\?[^"]*before=[^"]*)"/.exec(first)![1]!.replaceAll("&amp;", "&");
    const second = (await visit(next, { cookie })).body;
    expect([second.includes("Person9."), second.includes("Person0."), second.includes("Show older")]).toEqual([true, true, false]);
  });

  it("never lets a customer's text become part of the page", async () => {
    const attack = `"><script>alert(1)</script><img src=x onerror=alert(1)>`;
    s.ai({ ...full, name: attack, problem: attack, address: attack, owner_note: attack });
    await s.text(attack);
    await s.wait(SECOND);
    for (const path of ["/leads", `/leads/${await leadId()}`]) {
      const { body } = await visit(path, { cookie });
      expect(body).toContain("&lt;script&gt;");
      expect(body).not.toMatch(/<script|<img src=x/);
    }
  });
});

describe("photos", () => {
  const photo = "https://api.twilio.com/2010-04-01/Accounts/ACtest/Messages/MM1/Media/ME1";
  async function open(url: string, contentType: string) {
    const requests: { url: string; login: boolean }[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init);
      requests.push({ url: r.url, login: r.headers.has("authorization") });
      return r.url === photo ? new Response(null, { status: 307, headers: { location: "https://files.example/1" } }) : new Response("file");
    });
    s.ai({ problem: "x", asking_about: "name", reply: "Name?" });
    await s.text("look", [{ url, contentType }]);
    const message = await env.DB.prepare("SELECT id FROM messages WHERE direction = 'in'").first("id");
    return { requests, r: await visit(`/leads/${await leadId()}/media/${message}/0`, { cookie }) };
  }

  it("shows a photo without sending the Twilio login anywhere else", async () => {
    const { requests, r } = await open(photo, "image/jpeg");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/jpeg");
    expect(requests).toEqual([{ url: photo, login: true }, { url: "https://files.example/1", login: false }]);
  });

  it("only downloads other files, and never fetches from other sites", async () => {
    const page = await open(photo, "text/html");
    expect(page.r.headers.get("content-disposition")).toBe("attachment");
    expect(page.r.headers.get("content-type")).toBe("application/octet-stream");
    s = await setup(); cookie = cookieFrom(await signIn());
    const other = await open("https://api.twilio.com.evil.example/x", "image/png");
    expect([other.r.status, other.requests.length]).toEqual([404, 0]);
  });
});
