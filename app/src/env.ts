import { createBrain, type AiEnv } from "./ai.ts";
import { loadConfig } from "./config.ts";
import type { Deps } from "./engine.ts";
import type { LeadsEnv } from "./leads-page.ts";
import type { Scheduler } from "./scheduler.ts";
import { twilioSender, type TwilioEnv } from "./twilio.ts";

export type Env = AiEnv & TwilioEnv & LeadsEnv & Parameters<typeof loadConfig>[0] & {
  SCHEDULER: DurableObjectNamespace<Scheduler>;
};

/** The real thing: real clock, real AI, real texts. */
export function liveDeps(env: Env): Deps {
  return {
    db: env.DB,
    config: loadConfig(env),
    // Made when needed, so a missing AI key still lets the fallback text go out.
    brain: async (input) => createBrain(env)(input),
    send: twilioSender(env),
    now: Date.now,
  };
}
