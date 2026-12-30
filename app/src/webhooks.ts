import { handleDeliveryFailure, handleIncomingText, handleMissedCall, type Deps } from "./engine.ts";
import { isFromTwilio, twiml, type TwilioEnv } from "./twilio.ts";

/** Real US and Canadian numbers only. This skips blocked caller IDs, and keeps anyone from running up overseas text charges. */
const canBeTexted = (phone: string) => /^\+1[2-9]\d{9}$/.test(phone);

/**
 * Everything Twilio calls:
 *   /twilio/voice          a customer calls: ring the owner, or see missedAlready
 *   /twilio/voice/screen   the owner (or their voicemail) picks up: ask for 1
 *   /twilio/voice/accept   a key was pressed
 *   /twilio/voice/done     the attempt to reach the owner is over
 *   /twilio/voice/status   the customer's call ended, including when they hang up early
 *   /twilio/sms            a customer texts
 *   /twilio/sms/status     a text was delivered, or wasn't
 */
export async function handleTwilio(request: Request, env: TwilioEnv, d: Deps): Promise<Response> {
  if (request.method !== "POST") return new Response("Not found", { status: 404 });
  const path = request.url.slice(new URL(request.url).origin.length);
  const form = new URLSearchParams(await request.text());
  if (!(await isFromTwilio(env.TWILIO_AUTH_TOKEN ?? "", env.PUBLIC_URL + path, form, request.headers.get("x-twilio-signature")))) {
    return new Response("Forbidden", { status: 403 });
  }

  const url = new URL(request.url);
  const get = (name: string) => form.get(name) ?? "";
  const from = get("From");
  const { businessName, ownerPhone, existingNumber } = d.config;

  /**
   * With the owner's existing number, their phone has already rung and their carrier forwarded the call here.
   * Never ring them again: their carrier would forward that call back to us, in a loop.
   */
  const missedAlready = async () => {
    if (from === ownerPhone || (from && from === get("ForwardedFrom"))) {
      // Expected when the owner calls. Otherwise the carrier is hiding who called, and nobody can be texted.
      console.error("A forwarded call arrived without the customer's number");
    } else if (canBeTexted(from)) {
      await handleMissedCall(d, { callSid: get("CallSid"), from });
    }
    return twiml`<Say>Sorry, ${businessName} missed your call. Goodbye.</Say>`;
  };

  switch (url.pathname) {
    case "/twilio/voice": {
      if (existingNumber) return missedAlready();
      // answerOnBridge keeps the customer hearing normal ringing until the owner presses 1.
      const screen = `${env.PUBLIC_URL}/twilio/voice/screen?call=${encodeURIComponent(get("CallSid"))}`;
      const done = `${env.PUBLIC_URL}/twilio/voice/done`;
      return twiml`<Dial answerOnBridge="true" timeout="20" action="${done}"><Number url="${screen}">${ownerPhone}</Number></Dial>`;
    }
    case "/twilio/voice/screen": {
      const accept = `${env.PUBLIC_URL}/twilio/voice/accept?call=${encodeURIComponent(url.searchParams.get("call") ?? "")}`;
      return twiml`<Gather numDigits="1" timeout="8" action="${accept}"><Say>Customer call for ${businessName}. Press 1 to take it.</Say></Gather><Hangup/>`;
    }
    case "/twilio/voice/accept": {
      if (get("Digits") !== "1") return twiml`<Hangup/>`;
      await d.db.prepare("INSERT OR IGNORE INTO accepted_calls (call_sid, accepted_at) VALUES (?, ?)")
        .bind(url.searchParams.get("call"), d.now()).run();
      return twiml``; // Nothing more to say, so Twilio connects the two.
    }
    case "/twilio/voice/done":
    case "/twilio/voice/status": {
      if (existingNumber) return missedAlready();
      const accepted = await d.db.prepare("SELECT 1 FROM accepted_calls WHERE call_sid = ?").bind(get("CallSid")).first();
      if (accepted) return twiml``;
      // Both of these arrive for most missed calls. The engine handles each call once.
      if (canBeTexted(from) && from !== ownerPhone) await handleMissedCall(d, { callSid: get("CallSid"), from });
      return twiml`<Say>Sorry we missed your call. Goodbye.</Say>`;
    }
    case "/twilio/sms": {
      if (from === ownerPhone) {
        return twiml`<Message>${`This number only sends you lead alerts. To reach a customer, call or text them directly.`}</Message>`;
      }
      if (canBeTexted(from)) {
        await handleIncomingText(d, {
          messageSid: get("MessageSid"), from, body: get("Body"),
          media: Array.from({ length: Math.min(Number(get("NumMedia")) || 0, 10) }, (_, i) => ({
            url: get(`MediaUrl${i}`), contentType: get(`MediaContentType${i}`),
          })),
        });
      }
      return twiml``; // Replies are sent separately, a few seconds later.
    }
    case "/twilio/sms/status": {
      if (["failed", "undelivered"].includes(get("MessageStatus"))) {
        await handleDeliveryFailure(d, get("MessageSid"));
      }
      return new Response(null, { status: 204 });
    }
    default:
      return new Response("Not found", { status: 404 });
  }
}
