import type { Field, Lead } from "./types.ts";

// Messages with fixed wording. The AI never writes these.

export const FIRST_TEXT = "Hey, sorry we missed your call. What's going on? Reply STOP to opt out.";

/** For when the text comes from a different number than the one they called. */
export const firstTextFrom = (business: string) =>
  `Hi, this is ${business}. Sorry we missed your call. What's going on? Reply STOP to opt out.`;

export const safetyText = (business: string) =>
  "For your safety, get out of the building now. Once you're outside, call 911, and your gas company if you smell gas. " +
  `Don't go back in until they say it's safe. ${business} is being alerted too.`;

export const dangerFollowUp = (business: string) =>
  `Got it, passing this on to ${business}. If anyone may be in danger, stay outside and call 911.`;

export const optOutText = (business: string) =>
  `You're opted out and won't get more texts from ${business}. Reply START to opt back in.`;

export const optInText = "You're opted back in. What can we help with? Reply STOP to opt out.";

export const fallbackText = (business: string) =>
  `Thanks, I've passed your message to ${business} and they'll get back to you.`;

export const closingText = (business: string) => `Thanks, I'll pass this to ${business} so they can call you back.`;

export const abusiveText = (business: string) =>
  `I'll let ${business} know you called. This is an automated assistant, so I'll leave it there.`;

export const noPromiseText = (business: string) =>
  `I can't give prices or times here, but ${business} will go over that with you.`;

export const QUESTIONS: Record<Field, string> = {
  name: "What's your name?",
  address: "What's the address for the job?",
  problem: "What's the problem you're having?",
  urgency: "How urgent is it?",
  callback_time: "When's the best time to call you back?",
};

export function leadText(heading: string, lead: Lead, phone: string, missing: Field[]): string {
  const line = (label: string, value: string | null) => (value ? `${label}: ${value}` : null);
  const labels: Record<Field, string> = {
    name: "name", address: "address", problem: "problem", urgency: "urgency", callback_time: "callback time",
  };
  return [
    heading,
    `${lead.name ?? "Name unknown"}, ${phone}`,
    line("Address", lead.address),
    line("Problem", lead.problem),
    line("Urgency", lead.urgency),
    line("Call back", lead.callback_time),
    line("Note", lead.owner_note),
    missing.length ? `Missing: ${missing.map((f) => labels[f]).join(", ")}` : null,
  ].filter(Boolean).join("\n");
}
