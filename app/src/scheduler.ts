import { DurableObject } from "cloudflare:workers";
import { liveDeps, type Env } from "./env.ts";
import { nextJobDue, runDueJobs } from "./engine.ts";

/** The live timer. There is one, and its alarm is always set for the next job due. */
export class Scheduler extends DurableObject<Env> {
  /** Call after anything that may have added a job. */
  async wake(): Promise<void> {
    const due = await nextJobDue(this.env.DB);
    if (due !== null) await this.ctx.storage.setAlarm(Math.max(due, Date.now()));
  }

  override async alarm(): Promise<void> {
    try {
      await runDueJobs(liveDeps(this.env));
    } finally {
      await this.wake();
    }
  }
}

export const wakeScheduler = (env: Env) => env.SCHEDULER.get(env.SCHEDULER.idFromName("main")).wake();
