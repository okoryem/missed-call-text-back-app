import { DurableObject } from "cloudflare:workers";

/** Per day. The AI replies are what costs money. */
export const LIMITS = {
  reply: { each: 60, all: 300 },
  visitor: { each: 20, all: 400 },
} as const;

/** One shared counter for the whole demo. */
export class Limits extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS uses (day TEXT, key TEXT, n INTEGER NOT NULL, PRIMARY KEY (day, key))");
  }

  /** Counts one use, or says no without counting it. */
  async take(kind: keyof typeof LIMITS, ip: string): Promise<boolean> {
    const day = new Date().toISOString().slice(0, 10);
    // The address itself is never stored.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${day} ${ip}`));
    const who = `${kind} ${btoa(String.fromCharCode(...new Uint8Array(digest)))}`;
    // No waiting from here on, so uses at the same moment can't slip past.
    const { sql } = this.ctx.storage;
    sql.exec("DELETE FROM uses WHERE day <> ?", day);
    const used = (key: string) => sql.exec<{ n: number }>("SELECT n FROM uses WHERE key = ?", key).toArray()[0]?.n ?? 0;
    if (used(kind) >= LIMITS[kind].all || used(who) >= LIMITS[kind].each) return false;
    for (const key of [kind, who]) sql.exec("INSERT INTO uses VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET n = n + 1", day, key);
    return true;
  }
}
