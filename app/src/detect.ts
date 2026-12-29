import { isWinter, type Config } from "./config.ts";

// These checks run in code, before the AI and even when it is down. The AI looks for the same
// things, and either one can trigger. For danger, a false alarm is better than a miss.

const normalize = (text: string) => text.toLowerCase().replace(/[\u2018\u2019]/g, "'").trim();

const STOP_WORDS = new Set([
  "stop", "stopall", "stop all", "unsubscribe", "cancel", "end", "quit", "revoke", "optout", "opt out", "opt-out",
]);
const STOP_PHRASES = [
  /^(please )?stop( it| this| now| please)*$/,
  /\b(stop|quit) (texting|messaging|contacting|sending)\b/,
  // "Don't text me after 9" is a preference, not an opt-out.
  /\b(don't|dont|do not|never) (text|message|contact) (me|this number)\b(?! (after|before|until|till|at|on|during|between|tonight|while))/,
  /\bleave me alone\b/,
  /\bunsubscribe\b/,
  /\b(remove me|remove my number|take me off)\b/,
];

export function isOptOut(text: string): boolean {
  const t = normalize(text);
  return STOP_WORDS.has(t.replace(/[.!]+$/, "")) || STOP_PHRASES.some((p) => p.test(t.replace(/[.!]+$/, "")));
}

export const isOptIn = (text: string) => ["start", "unstop"].includes(normalize(text).replace(/[.!]+$/, ""));

const DANGER = [
  /\b(smell(s|ing)?|smelled|odor of|whiff of)( \w+){0,3} gas\b/,
  /\bgas( \w+)? (smell|odor|leak|leaking)\b/,
  /\bleaking gas\b/,
  /\brotten eggs?\b/,
  /\bcarbon monoxide\b/,
  /\bco2? (alarm|detector)\b/,
  /\bsmoke (is )?(coming|pouring|filling|from|everywhere)\b/,
  /\b(see|seeing|smell|smelling|there's|there is) smoke\b/,
  /\bis smoking\b/,
  /\b(on|caught|catching) fire\b/,
  /\b(there's|there is) a fire\b/,
  /\bsparks?\b(?! plug)|\bsparking\b/,
  /\b(electrocuted|electric shock|explosion|exploded)\b/,
];

export const isDanger = (text: string) => DANGER.some((p) => p.test(normalize(text)));

export const isEmergency = (text: string, config: Config, now: number) =>
  config.trade.emergencies.some((e) =>
    e.pattern.test(normalize(text)) && (!e.winterOnly || isWinter(now, config.timeZone)));

const PROMISES = [
  /[$€£]\s?\d/,
  /\b\d+ ?(dollars|bucks|usd)\b/i,
  /\b(send|sending|sent|dispatch|dispatching) (someone|somebody|a plumber|a technician|a tech|help|them)\b/i,
  /\b(on (his|her|their|our|the) way)\b/i,
  /\b(will|'ll|can) (be there|arrive|come( out| by| over)?|get there|stop by|call( you)?( back)?)\b[^.?!]{0,30}\b((at|by|within|in|before|after|around) (\d|noon|an hour|the hour)|today|tonight|tomorrow|this (morning|afternoon|evening))/i,
];

/** Last check that a reply never promises a price or an arrival time. */
export const makesPromise = (reply: string) => PROMISES.some((p) => p.test(reply.replace(/\u2019/g, "'")));
