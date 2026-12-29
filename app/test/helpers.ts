import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { AiInput, AiTurn } from "../src/ai.ts";
import { loadConfig, SECOND } from "../src/config.ts";
import { handleIncomingText, handleMissedCall, runDueJobs, type Deps } from "../src/engine.ts";
import type { Media, SendResult } from "../src/types.ts";

const testEnv = env as unknown as { DB: D1Database; TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };
export const CUSTOMER = "+15555550123";
export const OWNER = "+15555550100";

const blank: AiTurn = {
  danger: false, emergency: false, wants_opt_out: false, wants_call_now: false, kind: "job", name: null, address: null,
  problem: null, urgency: null, callback_time: null, owner_note: null, asking_about: null, reply: "",
};
type Step = Partial<AiTurn> | Error | ((input: AiInput) => Promise<Partial<AiTurn>>);

/** One customer, a pretend AI that plays back `steps`, and a clock the test controls. */
export async function setup(localTime = "2026-07-15T14:00:00-04:00") {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  await testEnv.DB.batch(["login_attempts", "accepted_calls", "jobs", "owner_alerts", "opt_outs", "leads", "messages", "calls", "conversations"]
    .map((t) => testEnv.DB.prepare(`DELETE FROM ${t}`)));
  let clock = Date.parse(localTime);
  let n = 0;
  const steps: Step[] = [];
  const inputs: AiInput[] = [];
  const sent: { to: string; body: string }[] = [];
  const result: Record<string, SendResult> = {};
  const s = {
    failSends: 0,
    /** What sending to a number returns, instead of working. */
    result,
    deps: {
      db: testEnv.DB,
      config: loadConfig({
        BUSINESS_NAME: "Demo Plumbing", OWNER_PHONE: OWNER, BUSINESS_TIMEZONE: "America/New_York", TRADE: "plumber",
      }),
      now: () => clock,
      send: async (to, body) => {
        if (s.failSends > 0) { s.failSends--; throw new Error("send failed"); }
        if (result[to]) return result[to];
        sent.push({ to, body });
        return { sid: `SMout${++n}` };
      },
      brain: async (input) => {
        inputs.push(input);
        const step = steps.shift();
        if (!step) throw new Error("Test gave the AI nothing to say");
        if (step instanceof Error) throw step;
        return { ...blank, ...(typeof step === "function" ? await step(input) : step) };
      },
    } satisfies Deps as Deps,
    inputs,
    ai: (...more: Step[]) => void steps.push(...more),
    toCustomer: () => sent.filter((m) => m.to === CUSTOMER).map((m) => m.body),
    toOwner: () => sent.filter((m) => m.to === OWNER).map((m) => m.body),
    call: (callSid = `CA${++n}`) => handleMissedCall(s.deps, { callSid, from: CUSTOMER }),
    /** The text arrives, but no time passes. */
    receive: (body: string, messageSid = `SM${++n}`, media?: Media[]) =>
      handleIncomingText(s.deps, { messageSid, from: CUSTOMER, body, media }),
    wait: async (ms: number) => { clock += ms; await runDueJobs(s.deps); },
    /** The text arrives and the reply goes out. */
    text: async (body: string, media?: Media[]) => { await s.receive(body, undefined, media); await s.wait(5 * SECOND); },
    lead: () => testEnv.DB.prepare("SELECT * FROM leads ORDER BY conversation_id DESC LIMIT 1").first<Record<string, unknown>>(),
    count: async (table: string) => (await testEnv.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n,
    outcomes: async () => (await testEnv.DB.prepare("SELECT outcome FROM calls ORDER BY id").all<{ outcome: string }>())
      .results.map((r) => r.outcome),
  };
  return s;
}
