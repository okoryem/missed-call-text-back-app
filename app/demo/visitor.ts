import { DurableObject } from "cloudflare:workers";
import schema1 from "../migrations/0001_initial.sql";
import schema2 from "../migrations/0002_accepted_calls.sql";
import schema3 from "../migrations/0003_leads_page.sql";
import { createBrain } from "../src/ai.ts";
import { DAY, loadConfig, localTime, MINUTE, nextDaytime } from "../src/config.ts";
import { handleIncomingText, handleMissedCall, nextJobDue, runDueJobs, type Deps } from "../src/engine.ts";
import { handleLeadsPage } from "../src/leads-page.ts";
import { FIELDS, type Lead } from "../src/types.ts";
import type { LIMITS } from "./limits.ts";
import { sqliteAsD1 } from "./sqlite-d1.ts";
import type { DemoEnv } from "./worker.ts";

/** Shown on the page. Each visitor only ever reaches their own pretend leads. */
const DEMO_PASSWORD = "simulator-only";
const MAX_TEXT = 500;

interface Demo { offset_ms: number; ai_off: number; last_error: string | null }

/** One visitor's private demo: their own database and clock, deleted after a day. */
export class Visitor extends DurableObject<DemoEnv> {
  private readonly db = sqliteAsD1(this.ctx.storage);
  /** One run at a time, so moving the clock can't start the same job twice. */
  private busy = false;

  private get isSetUp() {
    return this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'demo'").toArray().length > 0;
  }
  private setUp() {
    this.ctx.storage.transactionSync(() => {
      for (const schema of [schema1, schema2, schema3]) this.ctx.storage.sql.exec(schema);
      this.ctx.storage.sql.exec("CREATE TABLE demo (offset_ms INTEGER NOT NULL DEFAULT 0, ai_off INTEGER NOT NULL DEFAULT 0, last_error TEXT); INSERT INTO demo DEFAULT VALUES");
      // At night the owner's texts are held, so a demo opened then starts at 7am instead.
      this.ctx.storage.sql.exec("UPDATE demo SET offset_ms = ?", nextDaytime(Date.now(), this.env.BUSINESS_TIMEZONE) - Date.now());
    });
  }
  private get demo() { return this.ctx.storage.sql.exec("SELECT * FROM demo").one() as unknown as Demo; }

  private allowed(kind: keyof typeof LIMITS, ip: string) {
    return this.env.LIMITS.getByName("all").take(kind, ip);
  }

  override async alarm() {
    await this.ctx.storage.deleteAll();
  }

  private deps(ip: string): Deps {
    const setError = (message: string | null) => { if (this.isSetUp) this.ctx.storage.sql.exec("UPDATE demo SET last_error = ?", message); };
    return {
      db: this.db,
      config: loadConfig(this.env),
      now: () => Date.now() + this.demo.offset_ms,
      send: async () => ({}), // The engine already records every text, and the page shows those records.
      brain: async (input) => {
        let shown = "The AI isn't answering right now, so the app sent its backup reply.";
        try {
          if (this.demo.ai_off) { shown = "The AI is turned off, so the app sent its backup reply."; throw new Error("AI turned off"); }
          if (!(await this.allowed("reply", ip))) { shown = "The demo has used up its AI replies for today, so the app sent its backup reply."; throw new Error("Daily limit"); }
          const turn = await createBrain(this.env)(input);
          setError(null);
          return turn;
        } catch (error) {
          console.error("AI failed:", (error as Error).message);
          setError(shown);
          throw error;
        }
      },
    };
  }

  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const ip = request.headers.get("cf-connecting-ip") ?? "local";
    if (!this.isSetUp) {
      if (!(await this.allowed("visitor", ip))) return Response.json({ error: "The demo is full for today. Please come back tomorrow." }, { status: 429 });
      if (!this.isSetUp) {
        this.setUp();
        await this.ctx.storage.setAlarm(Date.now() + DAY);
      }
    }
    if (pathname.startsWith("/leads")) return handleLeadsPage(request, { DB: this.db, LEADS_PASSWORD: DEMO_PASSWORD }, loadConfig(this.env));

    const body = await request.json<Record<string, unknown> | null>().catch(() => null) ?? {};
    const d = this.deps(ip);
    const phone = String(body.phone ?? "");
    if (!/^\+1555555\d{4}$/.test(phone)) return Response.json({ error: "Not a pretend phone number" }, { status: 400 });
    const moveClock = (to: number) => this.ctx.storage.sql.exec("UPDATE demo SET offset_ms = ?", to - Date.now());

    if (["/skip", "/night", "/reset"].includes(pathname) && this.busy) {
      return Response.json({ error: "The AI is still replying. Try again in a moment." }, { status: 409 });
    }
    switch (pathname) {
      case "/state":
        if (!this.busy && ((await nextJobDue(this.db)) ?? Infinity) <= d.now() && !this.busy) {
          this.busy = true;
          this.ctx.waitUntil(runDueJobs(d).catch((e) => console.error(e)).finally(() => { this.busy = false; }));
        }
        break;
      case "/call":
        await handleMissedCall(d, { callSid: `CA${crypto.randomUUID()}`, from: phone });
        break;
      case "/text": {
        const text = {
          messageSid: `SM${crypto.randomUUID()}`, from: phone, body: String(body.text ?? "").slice(0, MAX_TEXT),
          media: body.photo ? [{ url: "https://example.com/pretend-photo.jpg", contentType: "image/jpeg" }] : [],
        };
        await Promise.all(Array.from({ length: body.twice ? 2 : 1 }, () => handleIncomingText(d, text)));
        break;
      }
      case "/skip":
        moveClock(d.now() + Math.min(Math.max(Number(body.minutes) || 0, 0) * MINUTE, 2 * DAY));
        break;
      case "/night":
        moveClock(nextHour(d.now(), 2, this.env.BUSINESS_TIMEZONE));
        break;
      case "/ai":
        this.ctx.storage.sql.exec("UPDATE demo SET ai_off = ?, last_error = NULL", body.off ? 1 : 0);
        break;
      case "/reset": {
        const deleteAt = await this.ctx.storage.getAlarm();
        await this.ctx.storage.deleteAll();
        this.setUp();
        await this.ctx.storage.setAlarm(deleteAt ?? Date.now() + DAY);
        break;
      }
      default:
        return new Response("Not found", { status: 404 });
    }
    return Response.json(this.view(phone));
  }

  private view(phone: string) {
    const all = <T extends Record<string, SqlStorageValue>>(sql: string) => this.ctx.storage.sql.exec<T>(sql, phone).toArray();
    const demo = this.demo;
    return {
      now: Date.now() + demo.offset_ms, timeZone: this.env.BUSINESS_TIMEZONE, aiOff: !!demo.ai_off, notice: demo.last_error, busy: this.busy, fields: FIELDS,
      messages: all("SELECT m.id, m.conversation_id, direction, body, media, kind, m.created_at, processed_at FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE customer_phone = ? ORDER BY m.id"),
      calls: all("SELECT outcome, created_at FROM calls WHERE customer_phone = ? ORDER BY id"),
      conversation: all("SELECT * FROM conversations WHERE customer_phone = ? ORDER BY id DESC LIMIT 1")[0] ?? null,
      lead: (all("SELECT l.* FROM leads l JOIN conversations c ON c.id = l.conversation_id WHERE customer_phone = ? ORDER BY c.id DESC LIMIT 1")[0] ?? null) as Lead | null,
      alerts: all("SELECT a.id, a.kind, a.body, a.created_at FROM owner_alerts a JOIN conversations c ON c.id = a.conversation_id WHERE customer_phone = ? ORDER BY a.id"),
      jobs: all("SELECT kind, due_at FROM jobs j JOIN conversations c ON c.id = j.conversation_id WHERE customer_phone = ? ORDER BY due_at"),
      optedOut: all("SELECT 1 FROM opt_outs WHERE phone = ?").length > 0,
    };
  }
}

/** The next time it is `hour` o'clock for the business. */
function nextHour(now: number, hour: number, timeZone: string): number {
  let t = Math.ceil((now + 1) / (15 * MINUTE)) * 15 * MINUTE;
  while (localTime(t, timeZone).hour !== hour) t += 15 * MINUTE;
  return t;
}
