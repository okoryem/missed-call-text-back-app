import type { SendText } from "./types.ts";

export interface TwilioEnv {
  /** Where Twilio reaches this app, e.g. https://example.workers.dev */
  PUBLIC_URL: string;
  TWILIO_NUMBER: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
}

/** Checks that a request really came from Twilio: HMAC-SHA1 of the full URL plus the sorted form fields. */
export async function isFromTwilio(token: string, url: string, form: URLSearchParams, signature: string | null): Promise<boolean> {
  if (!token || !signature) return false;
  let given: Uint8Array<ArrayBuffer>;
  try {
    given = Uint8Array.from(atob(signature), (c) => c.charCodeAt(0));
  } catch {
    return false;
  }
  const data = url + [...new Set(form.keys())].sort()
    .flatMap((key) => [...new Set(form.getAll(key))].sort().map((value) => key + value)).join("");
  const encode = (s: string) => new TextEncoder().encode(s);
  const key = await crypto.subtle.importKey("raw", encode(token), { name: "HMAC", hash: "SHA-1" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, given, encode(data));
}

/** Replied STOP, so Twilio blocks texts to them. */
const OPTED_OUT = 21610;
/** Not a number that can get texts: invalid, landline, or a region we can't text. Trying again won't help. */
const UNREACHABLE = new Set([21211, 21408, 21612, 21614, 21635]);

export function twilioSender(env: TwilioEnv, fetchFn: typeof fetch = (...args) => fetch(...args)): SendText {
  const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token } = env;
  if (!sid || !token) throw new Error("TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN must be set");
  return async (to, body) => {
    const response = await fetchFn(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`${sid}:${token}`)}` },
      body: new URLSearchParams({
        To: to, From: env.TWILIO_NUMBER, Body: body, StatusCallback: `${env.PUBLIC_URL}/twilio/sms/status`,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const result = await response.json<{ sid?: string; code?: number }>().catch(() => ({}) as { sid?: string; code?: number });
    if (response.ok) return { sid: result.sid };
    if (result.code === OPTED_OUT) return { failure: "opted_out" };
    if (result.code && UNREACHABLE.has(result.code)) return { failure: "unreachable" };
    throw new Error(`Twilio refused a text: HTTP ${response.status}, code ${result.code ?? "none"}`);
  };
}

const escapeXml = (s: string) =>
  s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!);

/** Builds a TwiML reply, escaping every value put into it. */
export const twiml = (parts: TemplateStringsArray, ...values: string[]) =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${String.raw({ raw: parts }, ...values.map(escapeXml))}</Response>`, {
    headers: { "content-type": "text/xml; charset=utf-8" },
  });
