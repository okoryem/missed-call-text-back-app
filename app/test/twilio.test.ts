import { runDurableObjectAlarm } from "cloudflare:test";
import { env as rawEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env.ts";
import worker from "../src/index.ts";
import { isFromTwilio, twilioSender } from "../src/twilio.ts";
import { CUSTOMER, OWNER, setup } from "./helpers.ts";

const env = rawEnv as unknown as Env;
const BASE = "https://example.com";

/** Signs the way Twilio does. The check below proves our reading of the rules against Twilio's own library. */
async function sign(url: string, params: Record<string, string>) {
  const encode = (s: string) => new TextEncoder().encode(s);
  const key = await crypto.subtle.importKey("raw", encode("test-token"), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, encode(data)))));
}
async function twilio(path: string, params: Record<string, string>, signature?: string, settings = env) {
  const url = BASE + path;
  const response = await worker.fetch!(new Request(url, {
    method: "POST", body: new URLSearchParams(params),
    headers: { "x-twilio-signature": signature ?? await sign(url, params) },
  }) as never, settings);
  return { status: response.status, body: await response.text() };
}

// Stands in for Twilio and the AI, so nothing leaves this computer.
let sent: { to: string; body: string; callback: string }[];
let twilioAnswer: () => Response;
let ai: Record<string, unknown>;
const to = (phone: string) => sent.filter((m) => m.to === phone).map((m) => m.body);
beforeEach(async () => {
  await setup();
  sent = [];
  twilioAnswer = () => Response.json({ sid: `SMout${sent.length}` }, { status: 201 });
  ai = {
    danger: false, emergency: false, wants_opt_out: false, wants_call_now: false, kind: "job", name: null, address: null,
    problem: "Clogged sink", urgency: null, callback_time: null, owner_note: null, asking_about: "name", reply: "What's your name?",
  };
  vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === "https://api.twilio.com/2010-04-01/Accounts/ACtest/Messages.json") {
      const form = new URLSearchParams(await request.text());
      const answer = twilioAnswer();
      if (answer.ok) sent.push({ to: form.get("To")!, body: form.get("Body")!, callback: form.get("StatusCallback")! });
      return answer;
    }
    if (request.url === "https://openrouter.ai/api/v1/messages") {
      return Response.json({
        id: "m", type: "message", role: "assistant", model: "m", stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: JSON.stringify(ai) }],
      });
    }
    throw new Error(`Unexpected request to ${request.url}`);
  });
});
afterEach(() => vi.unstubAllGlobals());

const refuse = (code: number, status = 400) => () => Response.json({ code }, { status });
const runTimer = () => runDurableObjectAlarm(env.SCHEDULER.get(env.SCHEDULER.idFromName("main")) as never);
const makeDue = () => env.DB.prepare("UPDATE jobs SET due_at = 0").run();

describe("checking that Twilio sent it", () => {
  it("matches a signature made by Twilio's own library", async () => {
    const vector = {"url": "https://example.com/twilio/voice/screen?call=CA123%2B4&x=a%20b", "params": {"From": "+15555550123", "CallSid": "CA123", "Body": "Caf\u00e9 & \"pipe\" burst \ud83d\udebf", "Digits": "1", "Empty": ""}, "signature": "4LsE9evQ3u815wU7QJEh0fhE6z4="};
    expect(await isFromTwilio("test-token", vector.url, new URLSearchParams(vector.params), vector.signature)).toBe(true);
    expect(await isFromTwilio("other-token", vector.url, new URLSearchParams(vector.params), vector.signature)).toBe(false);
    expect(await isFromTwilio("", vector.url, new URLSearchParams(vector.params), vector.signature)).toBe(false);
  });

  it("rejects unsigned, wrongly signed and altered requests, and does nothing", async () => {
    const text = { From: CUSTOMER, MessageSid: "SM1", Body: "I smell gas" };
    for (const bad of ["", "not base64!", btoa("wrong"), await sign(`${BASE}/twilio/sms`, { ...text, Body: "hi" })]) {
      expect((await twilio("/twilio/sms", text, bad)).status).toBe(403);
    }
    expect(sent).toHaveLength(0);
    expect(await env.DB.prepare("SELECT 1 FROM messages").first()).toBeNull();
  });
});

describe("calls", () => {
  const call = { CallSid: "CA1", From: CUSTOMER };

  it("rings the owner, who must press 1", async () => {
    const ring = await twilio("/twilio/voice", call);
    expect(ring.body).toContain('answerOnBridge="true"');
    expect(ring.body).toContain(`<Number url="https://example.com/twilio/voice/screen?call=CA1">${OWNER}</Number>`);
    const screen = await twilio("/twilio/voice/screen?call=CA1", { CallSid: "CAowner", From: CUSTOMER });
    expect(screen.body).toContain("Press 1");
    expect(screen.body).toContain("<Hangup/>");
  });

  it("sends no text when the owner pressed 1", async () => {
    expect((await twilio("/twilio/voice/accept?call=CA1", { CallSid: "CAowner", Digits: "1" })).body).toContain("<Response></Response>");
    await twilio("/twilio/voice/done", { ...call, DialCallStatus: "completed" });
    await twilio("/twilio/voice/status", { ...call, CallStatus: "completed" });
    expect(sent).toHaveLength(0);
  });

  it("texts the caller once when voicemail answers, even though Twilio says the call completed", async () => {
    await twilio("/twilio/voice/screen?call=CA1", { CallSid: "CAowner" });
    await twilio("/twilio/voice/done", { ...call, DialCallStatus: "completed" });
    await twilio("/twilio/voice/status", { ...call, CallStatus: "completed" });
    expect(to(CUSTOMER)).toEqual(["Hey, sorry we missed your call. What's going on? Reply STOP to opt out."]);
  });

  it("counts a wrong key as missed, and texts a caller who hung up early", async () => {
    expect((await twilio("/twilio/voice/accept?call=CA1", { CallSid: "CAowner", Digits: "5" })).body).toContain("<Hangup/>");
    await twilio("/twilio/voice/status", { ...call, CallStatus: "no-answer" });
    expect(to(CUSTOMER)).toHaveLength(1);
  });

  it("doesn't text blocked, overseas or the owner's own numbers", async () => {
    for (const [i, From] of ["anonymous", "+266696687", "+442071234567", "", OWNER].entries()) {
      await twilio("/twilio/voice/done", { CallSid: `CA${i}`, From });
    }
    expect(sent).toHaveLength(0);
  });
});

describe("calls forwarded from the owner's existing number", () => {
  const forwarded = (path: string, params: Record<string, string>) =>
    twilio(path, { CallSid: "CA1", From: CUSTOMER, ...params }, undefined, { ...env, CALL_SETUP: "existing-number" });

  it("texts the caller straight away, says who it's from, and never rings the owner again", async () => {
    const answer = await forwarded("/twilio/voice", {});
    expect(answer.body).not.toContain("<Dial");
    expect(answer.body).toContain("<Say>Sorry, Demo Plumbing missed your call. Goodbye.</Say>");
    await forwarded("/twilio/voice/status", { CallStatus: "completed" });
    expect(sent.map((m) => [m.to, m.body])).toEqual([
      [CUSTOMER, "Hi, this is Demo Plumbing. Sorry we missed your call. What's going on? Reply STOP to opt out."],
    ]);
  });

  it("texts a caller who hangs up before the call is answered here, and doesn't repeat it if they call again", async () => {
    await forwarded("/twilio/voice/status", { CallStatus: "no-answer" });
    await forwarded("/twilio/voice", { CallSid: "CA2" });
    expect(to(CUSTOMER)).toHaveLength(1);
  });

  it("doesn't text the business when the carrier hides who called, or a blocked number", async () => {
    const line = "+15555550177";
    const hidden: Record<string, string>[] = [{ From: OWNER }, { From: line, ForwardedFrom: line }, { From: "anonymous" }, { From: "" }];
    for (const [i, params] of hidden.entries()) {
      expect((await forwarded("/twilio/voice", { CallSid: `CA${i}`, ...params })).body).toContain("Goodbye");
    }
    expect(sent).toHaveLength(0);
    // The carrier naming the business as the forwarder is normal.
    await forwarded("/twilio/voice", { CallSid: "CA9", ForwardedFrom: line });
    expect(to(CUSTOMER)).toHaveLength(1);
  });

  it("stops on a misspelled setting instead of guessing", async () => {
    await expect(twilio("/twilio/voice", { CallSid: "CA1", From: CUSTOMER }, undefined, { ...env, CALL_SETUP: "existing" })).rejects.toThrow("CALL_SETUP");
  });
});

describe("texts", () => {
  const text = { From: CUSTOMER, MessageSid: "SM1", Body: "my sink is clogged", NumMedia: "1", MediaUrl0: "https://api.twilio.com/x", MediaContentType0: "image/jpeg" };

  it("saves the text and photo, then the live timer sends the reply", async () => {
    expect((await twilio("/twilio/sms", text)).body).toContain("<Response></Response>");
    expect(sent).toHaveLength(0);
    const row = await env.DB.prepare("SELECT media FROM messages").first<{ media: string }>();
    expect(JSON.parse(row!.media)).toEqual([{ url: "https://api.twilio.com/x", contentType: "image/jpeg" }]);
    await makeDue();
    expect(await runTimer()).toBe(true);
    expect(to(CUSTOMER)).toEqual(["What's your name?"]);
    expect(sent[0]!.callback).toBe("https://example.com/twilio/sms/status");
    // The timer is set again for the 15-minute partial lead.
    await makeDue();
    expect(await runTimer()).toBe(true);
  });

  it("handles the same text delivered twice, and two at once from a new number", async () => {
    await Promise.all([twilio("/twilio/sms", text), twilio("/twilio/sms", text), twilio("/twilio/sms", { ...text, MessageSid: "SM2" })]);
    const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
    expect([await count("messages"), await count("conversations"), await count("leads")]).toEqual([2, 1, 1]);
  });

  it("sends the safety text immediately, without waiting for the timer", async () => {
    await twilio("/twilio/sms", { ...text, Body: "I smell gas" });
    expect(to(CUSTOMER)[0]).toContain("get out of the building");
    expect(to(OWNER)[0]).toContain("DANGER");
  });

  it("doesn't treat the owner as a customer", async () => {
    expect((await twilio("/twilio/sms", { ...text, From: OWNER })).body).toContain("<Message>This number only");
    expect(await env.DB.prepare("SELECT 1 FROM messages").first()).toBeNull();
  });

  it("doesn't confirm STOP a second time when Twilio already has", async () => {
    twilioAnswer = refuse(21610);
    expect((await twilio("/twilio/sms", { ...text, Body: "STOP" })).status).toBe(200);
    expect(sent).toHaveLength(0);
    expect(await env.DB.prepare("SELECT phone FROM opt_outs").first("phone")).toBe(CUSTOMER);
  });
});

describe("texts that don't arrive", () => {
  const status = (MessageSid: string, MessageStatus: string) => twilio("/twilio/sms/status", { MessageSid, MessageStatus, ErrorCode: "30006" });

  it("tells the owner to call back a landline, once", async () => {
    await twilio("/twilio/voice/done", { CallSid: "CA1", From: CUSTOMER });
    const { sid } = (await env.DB.prepare("SELECT message_sid AS sid FROM messages").first<{ sid: string }>())!;
    await status(sid, "delivered");
    expect(to(OWNER)).toHaveLength(0);
    await status(sid, "undelivered");
    await status(sid, "undelivered");
    await status("SMunknown", "failed");
    expect(to(OWNER)).toHaveLength(1);
    expect(to(OWNER)[0]).toContain("Couldn't text this caller. Please call them back");
    expect(to(OWNER)[0]).toContain(CUSTOMER);
  });

  it("tells the owner when Twilio refuses the number or is having trouble", async () => {
    for (const [i, bad] of [refuse(21614), refuse(20500, 500)].entries()) {
      let first = true;
      twilioAnswer = () => (first ? ((first = false), bad()) : Response.json({ sid: `SMowner${i}` }, { status: 201 }));
      expect((await twilio("/twilio/voice/done", { CallSid: `CA${i}`, From: `+1555555020${i}` })).status).toBe(200);
      expect(to(OWNER)).toHaveLength(i + 1);
    }
  });

  it("says which settings are missing", () => {
    expect(() => twilioSender({ PUBLIC_URL: BASE, TWILIO_NUMBER: "+15555550199" })).toThrow("must be set");
  });
});
