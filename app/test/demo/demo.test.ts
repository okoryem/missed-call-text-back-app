import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env as rawEnv } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LIMITS } from "../../demo/limits.ts";
import worker, { type DemoEnv } from "../../demo/worker.ts";

const env = rawEnv as unknown as DemoEnv;
const BASE = "https://demo.example";
const PHONE = "+15555550123";
let ipCount = 0, aiCalls = 0, turn: Record<string, unknown>;

const blank = {
  danger: false, emergency: false, wants_opt_out: false, wants_call_now: false, kind: "job", name: null, address: null,
  problem: null, urgency: null, callback_time: null, owner_note: null, asking_about: null, reply: "Okay!",
};
beforeEach(() => {
  aiCalls = 0;
  turn = { problem: "Clogged sink", asking_about: "name", reply: "What's your name?" };
  vi.stubGlobal("fetch", async () => {
    aiCalls++;
    return Response.json({ id: "m", type: "message", role: "assistant", model: "x", stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: JSON.stringify({ ...blank, ...turn }) }] });
  });
});
afterEach(() => vi.unstubAllGlobals());

const send = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
  worker.fetch!(new Request(BASE + path, { redirect: "manual", ...init }) as never, env);

async function visitor(ip = `10.0.0.${++ipCount}`) {
  const cookie = (await send("/")).headers.get("set-cookie")!.split(";")[0]!;
  const post = async (path: string, body = {}) => {
    const r = await send(path, { method: "POST", headers: { cookie, "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify({ phone: PHONE, ...body }) });
    return { status: r.status, body: await r.json<any>() };
  };
  /** Moves past the short pause before a reply, and waits for the reply. */
  const reply = async () => {
    await post("/skip", { minutes: 1 });
    let s = await post("/state");
    while (s.body.busy) { await new Promise((r) => setTimeout(r, 5)); s = await post("/state"); }
    return s.body;
  };
  const leads = async () => {
    const login = await send("/leads/login", { method: "POST", headers: { cookie, origin: BASE }, body: new URLSearchParams({ password: "simulator-only" }) });
    const session = login.headers.get("set-cookie")!.split(";")[0]!;
    return (await send("/leads", { headers: { cookie: `${cookie}; ${session}` } })).text();
  };
  return { cookie, post, reply, leads, stub: env.VISITORS.getByName(cookie.split("=")[1]!) };
}
const last = (s: any) => s.messages.at(-1).body;

it("runs a whole conversation and shows the lead", async () => {
  const v = await visitor();
  expect((await v.post("/call")).body.messages).toHaveLength(1);
  await v.post("/text", { text: "sink is clogged", twice: true });
  const s = await v.reply();
  expect(last(s)).toBe("What's your name?");
  expect(s.messages).toHaveLength(3);
  expect(s.lead).toMatchObject({ problem: "Clogged sink" });
  await v.post("/skip", { minutes: 20 });
  await v.reply();
  await v.post("/skip", { minutes: 1440 }); // In case it was held overnight.
  expect((await v.reply()).alerts).toHaveLength(1);
  expect(await v.leads()).toContain("Clogged sink");
});

it("handles gas and STOP without the AI", async () => {
  const v = await visitor();
  await v.post("/text", { text: "I smell gas" });
  expect((await v.reply()).alerts[0].body).toMatch(/^DANGER/);
  await v.post("/text", { text: "STOP" });
  expect((await v.reply()).optedOut).toBe(true);
  expect(aiCalls).toBe(0);
});

it("keeps visitors apart, even with the same pretend number", async () => {
  const [a, b] = [await visitor(), await visitor()];
  const start = (await b.post("/state")).body.now;
  await a.post("/call");
  await a.post("/text", { text: "my secret address" });
  await a.reply();
  await a.post("/night");
  const seen = (await b.post("/state")).body;
  expect([seen.messages, seen.calls, seen.lead]).toEqual([[], [], null]);
  expect(Math.abs(seen.now - start)).toBeLessThan(60_000);
  expect(await b.leads()).not.toContain("Clogged sink");
  await b.post("/reset");
  expect((await a.post("/state")).body.messages.length).toBeGreaterThan(1);
});

it("deletes everything after a day, and still does after a reset", async () => {
  const v = await visitor();
  await v.post("/call");
  await v.post("/reset");
  await v.post("/text", { text: "private" });
  const due = await runInDurableObject(v.stub, (_, state) => state.storage.getAlarm());
  expect(due! - Date.now()).toBeLessThanOrEqual(24 * 3600_000);
  expect(await runDurableObjectAlarm(v.stub)).toBe(true);
  expect(await runInDurableObject(v.stub, (_, state) => state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name IN ('messages', 'demo')").toArray())).toEqual([]);
  expect((await v.post("/state")).body.messages).toEqual([]);
});

it("counts uses made at the same moment, for one person and for everyone", async () => {
  const limits = env.LIMITS.getByName("counting");
  const one = await Promise.all(Array.from({ length: LIMITS.reply.each + 10 }, () => limits.take("reply", "one")));
  expect(one.filter(Boolean)).toHaveLength(LIMITS.reply.each);
  const others = await Promise.all(Array.from({ length: LIMITS.reply.all }, (_, i) => limits.take("reply", `ip${i}`)));
  expect(others.filter(Boolean)).toHaveLength(LIMITS.reply.all - LIMITS.reply.each);
  expect(await limits.take("visitor", "one")).toBe(true);
});

it("stops paying for AI at the limit, and says so", async () => {
  const v = await visitor("9.9.9.9");
  await v.post("/call");
  for (let i = 0; i < LIMITS.reply.each; i++) await env.LIMITS.getByName("all").take("reply", "9.9.9.9");
  await v.post("/text", { text: "hello?" });
  const s = await v.reply();
  expect(aiCalls).toBe(0);
  expect(s.notice).toContain("used up its AI replies for today");
  expect(s.messages.at(-1).direction).toBe("out"); // The backup reply still goes out.
});

it("limits new visitors, bad requests and long texts", async () => {
  for (let i = 0; i < LIMITS.visitor.each; i++) await env.LIMITS.getByName("all").take("visitor", "8.8.8.8");
  expect((await (await visitor("8.8.8.8")).post("/state")).status).toBe(429);
  const v = await visitor();
  await v.post("/text", { text: "x".repeat(5000) });
  expect((await v.post("/state")).body.messages[0].body).toHaveLength(500);
  expect((await v.post("/call", { phone: "+12125551234" })).status).toBe(400);
  expect((await send("/state", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(400);
  expect((await send("/state", { method: "POST", headers: { cookie: v.cookie, "content-type": "text/plain" }, body: "{}" })).status).toBe(404);
});

it("starts during the day, even when opened at night", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-07-15T23:00:00-04:00") });
  try {
    const { now } = (await (await visitor()).post("/state")).body;
    expect(new Date(now).toISOString()).toBe("2026-07-16T11:00:00.000Z");
  } finally { vi.useRealTimers(); }
});
