import { trades, type Trade } from "./trades/index.ts";

export interface Config {
  businessName: string;
  ownerPhone: string;
  timeZone: string;
  trade: Trade;
  /** Customers call the owner's own number, and its carrier forwards the calls nobody answers to us. */
  existingNumber: boolean;
}

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** Wait this long after a text, so several quick texts get one reply. */
export const REPLY_DELAY = 4 * SECOND;
export const QUIET_AFTER = 15 * MINUTE;
export const SAME_JOB_WINDOW = DAY;
export const MAX_ASKS = 2;
/** Stops a runaway exchange, such as two bots texting each other. */
export const MAX_REPLIES = 25;
const NIGHT_STARTS = 21;
const NIGHT_ENDS = 7;

export function loadConfig(env: {
  BUSINESS_NAME: string; OWNER_PHONE: string; BUSINESS_TIMEZONE: string; TRADE: string; CALL_SETUP?: string;
}): Config {
  const trade = trades[env.TRADE];
  if (!trade) throw new Error(`Unknown TRADE "${env.TRADE}"`);
  const setup = env.CALL_SETUP ?? "new-number";
  if (setup !== "new-number" && setup !== "existing-number") throw new Error(`Unknown CALL_SETUP "${setup}"`);
  return { businessName: env.BUSINESS_NAME, ownerPhone: env.OWNER_PHONE, timeZone: env.BUSINESS_TIMEZONE, trade, existingNumber: setup === "existing-number" };
}

export function localTime(now: number, timeZone: string): { hour: number; month: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23", month: "numeric" })
    .formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return { hour: get("hour"), month: get("month") };
}

export const isWinter = (now: number, timeZone: string) => [11, 12, 1, 2, 3].includes(localTime(now, timeZone).month);

const isNight = (now: number, timeZone: string) => {
  const { hour } = localTime(now, timeZone);
  return hour >= NIGHT_STARTS || hour < NIGHT_ENDS;
};

/** When a non-emergency owner text may go out: now, or the next morning. */
export function nextDaytime(now: number, timeZone: string): number {
  let t = now;
  if (!isNight(t, timeZone)) return t;
  // Step in quarter hours: handles clock changes and half-hour time zones.
  t = Math.ceil(t / (15 * MINUTE)) * 15 * MINUTE;
  while (isNight(t, timeZone)) t += 15 * MINUTE;
  return t;
}
