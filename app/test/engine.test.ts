import { describe, expect, it } from "vitest";
import { HOUR, MAX_REPLIES, MINUTE, SECOND } from "../src/config.ts";
import { FIRST_TEXT } from "../src/texts.ts";
import { setup } from "./helpers.ts";

const full = {
  name: "Sam", address: "12 Oak St", problem: "Kitchen sink is clogged", urgency: "soon" as const, callback_time: "after 5",
};
const askName = { problem: full.problem, asking_about: "name" as const, reply: "Sorry to hear that. What's your name?" };

describe("a normal job", () => {
  it("collects details one at a time, saves as it goes, then texts the owner", async () => {
    const s = await setup();
    s.ai(askName,
      { name: "Sam", asking_about: "address", reply: "Thanks Sam. What's the address?" },
      { address: "12 Oak St", asking_about: "urgency", reply: "How soon do you need it looked at?" },
      { urgency: "soon", asking_about: "callback_time", reply: "When's a good time to call?" },
      { callback_time: "after 5", reply: "Great, I'll pass this to Demo Plumbing." });
    await s.call();
    await s.text("my kitchen sink is clogged");
    expect(await s.lead()).toMatchObject({ problem: full.problem, name: null, status: "new" });
    for (const t of ["Sam", "12 Oak St", "this week", "after 5"]) await s.text(t);
    expect(s.toCustomer()[0]).toBe(FIRST_TEXT);
    expect(s.toCustomer()).toHaveLength(6);
    expect(await s.lead()).toMatchObject(full);
    await s.wait(SECOND);
    expect(s.toOwner()).toHaveLength(1);
    expect(s.toOwner()[0]).toContain("New lead\nSam, +15555550123\nAddress: 12 Oak St");
    expect(s.toOwner()[0]).not.toContain("Missing");
    await s.wait(HOUR);
    expect(s.toOwner()).toHaveLength(1);
  });

  it("finishes at once when everything is in one text", async () => {
    const s = await setup();
    s.ai({ ...full, reply: "Thanks Sam, I'll pass this on." });
    await s.call();
    await s.text("everything");
    await s.wait(SECOND);
    expect(s.toCustomer()).toHaveLength(2);
    expect(s.toOwner()).toHaveLength(1);
  });

  it("sends one reply to several quick texts", async () => {
    const s = await setup();
    s.ai(askName);
    await s.receive("hi");
    await s.wait(2 * SECOND);
    await s.receive("sink is clogged");
    await s.wait(3 * SECOND);
    expect(s.toCustomer()).toHaveLength(0);
    await s.wait(2 * SECOND);
    expect(s.toCustomer()).toHaveLength(1);
    expect(s.inputs[0]!.transcript.filter((t) => t.pending)).toHaveLength(2);
  });

  it("drops an answer if a new text arrives while the AI is thinking", async () => {
    const s = await setup();
    s.ai(async () => { await s.receive("actually the bathroom sink"); return askName; }, askName);
    await s.text("sink is clogged");
    expect(s.toCustomer()).toHaveLength(0);
    await s.wait(5 * SECOND);
    expect(s.toCustomer()).toHaveLength(1);
  });
});

describe("danger and emergencies", () => {
  it("sends the fixed safety text and alerts the owner without waiting or using the AI", async () => {
    const s = await setup("2026-07-15T02:00:00-04:00");
    await s.call();
    await s.receive("I smell gas in the basement");
    expect(s.toCustomer()[1]).toContain("get out of the building now");
    expect(s.toOwner()[0]).toContain("DANGER");
    await s.text("ok we're outside");
    await s.text("now what");
    expect(s.inputs).toHaveLength(0);
    expect(s.toCustomer()).toHaveLength(3); // First text, safety text, one follow-up.
    expect(s.toOwner()).toHaveLength(3);
  });

  it("catches danger that only the AI notices, even mid-conversation", async () => {
    const s = await setup();
    s.ai(askName, { danger: true, reply: "ignored" });
    await s.text("sink is clogged");
    await s.text("also the outlet by it is hot and buzzing");
    expect(s.toCustomer().at(-1)).toContain("get out of the building now");
    expect(s.toOwner()[0]).toContain("DANGER");
  });

  it("tries again if the safety text fails to send", async () => {
    const s = await setup();
    s.failSends = 1;
    await expect(s.receive("there's a gas leak")).rejects.toThrow("send failed");
    await s.wait(5 * SECOND);
    expect(s.toCustomer()[0]).toContain("get out of the building now");
  });

  it("alerts the owner about an emergency right away at night, then keeps collecting", async () => {
    const s = await setup("2026-07-15T02:00:00-04:00");
    s.ai({ problem: "Burst pipe", emergency: true, asking_about: "address", reply: "What's the address?" },
      { ...full, problem: null, reply: "Thanks, passing this on now." });
    await s.receive("a pipe burst!!");
    expect(s.toOwner()[0]).toContain("EMERGENCY");
    await s.wait(5 * SECOND);
    await s.text("12 Oak St, Sam");
    await s.wait(SECOND);
    expect(s.toOwner()).toHaveLength(2);
    expect(s.toOwner()[1]).toContain("EMERGENCY New lead");
    expect(await s.lead()).toMatchObject({ urgency: "emergency", problem: "Burst pipe" });
  });
});

describe("emergencies partway through", () => {
  it("alerts the owner when an ordinary job turns into an emergency, and asks for the address first", async () => {
    const s = await setup();
    s.ai(askName, { emergency: true, reply: "" });
    await s.text("sink is clogged");
    expect(s.toOwner()).toHaveLength(0);
    await s.text("now its flooding the kitchen");
    expect(s.toOwner()[0]).toContain("EMERGENCY");
    expect(s.inputs[1]!.canAsk[0]).toBe("address");
    expect(s.toCustomer().at(-1)).toBe("What's the address for the job?");
  });

  it("alerts the owner when only the AI notices, and only once", async () => {
    const s = await setup();
    const turn = { emergency: true, problem: "Ceiling is bulging with water", asking_about: "address" as const, reply: "What's the address?" };
    s.ai(turn, turn);
    await s.text("the ceiling is bulging");
    await s.text("please hurry");
    expect(s.toOwner().filter((t) => t.includes("still getting details"))).toHaveLength(1);
  });
});

describe("opting out", () => {
  it("honors an opt-out only the AI understands", async () => {
    const s = await setup();
    s.ai({ wants_opt_out: true, reply: "ignored" });
    await s.text("pls no more of these");
    await s.text("hello");
    expect(s.toCustomer()).toHaveLength(1);
    expect(s.toCustomer()[0]).toContain("opted out");
  });

  it("confirms once, then never texts that number again", async () => {
    const s = await setup();
    await s.call();
    await s.text("STOP");
    await s.text("stop");
    await s.text("hello?");
    await s.wait(25 * HOUR);
    await s.call();
    expect(s.toCustomer()).toHaveLength(2);
    expect(s.toCustomer()[1]).toContain("opted out");
    expect(await s.outcomes()).toEqual(["texted", "opted_out"]);
    expect(s.inputs).toHaveLength(0);
  });

  it("honors an opt-out that arrives while the AI is thinking", async () => {
    const s = await setup();
    s.ai(async () => { await s.receive("STOP"); return askName; });
    await s.text("sink is clogged");
    await s.wait(MINUTE);
    expect(s.toCustomer()).toHaveLength(1);
    expect(s.toCustomer()[0]).toContain("opted out");
  });

  it("still tells the owner about danger, and allows opting back in", async () => {
    const s = await setup();
    await s.text("STOP");
    await s.text("I smell gas");
    expect(s.toCustomer()).toHaveLength(1);
    expect(s.toOwner()[0]).toContain("DANGER");
    await s.text("START");
    expect(s.toCustomer()[1]).toContain("opted back in");
  });

  it("keeps the lead they gave before opting out", async () => {
    const s = await setup();
    s.ai(askName);
    await s.text("sink is clogged");
    await s.text("leave me alone");
    await s.wait(SECOND);
    expect(s.toOwner()[0]).toContain(full.problem);
  });
});

describe("messy answers", () => {
  it("saves a vague problem, asks one simpler question about it, then moves on", async () => {
    const s = await setup();
    const vague = { problem: "Something is broken", asking_about: "problem" as const, reply: "What's broken?" };
    s.ai(vague, vague);
    await s.text("it's broken");
    await s.text("idk just broken");
    expect(s.toCustomer()).toEqual(["What's broken?", "What's your name?"]);
    expect(await s.lead()).toMatchObject({ problem: "Something is broken" });
  });

  it("replaces a detail the customer corrects", async () => {
    const s = await setup();
    s.ai({ ...full, callback_time: null, asking_about: "callback_time", reply: "When should they call?" },
      { address: "14 Oak St", asking_about: "callback_time", reply: "Got it. When should they call?" });
    await s.text("everything but the time");
    await s.text("sorry its 14 oak");
    expect(await s.lead()).toMatchObject({ address: "14 Oak St", name: "Sam" });
  });

  it("saves photos for the owner", async () => {
    const s = await setup();
    s.ai(askName);
    await s.text("look", [{ url: "https://example.com/1", contentType: "image/jpeg" }]);
    const row = await s.deps.db.prepare("SELECT media FROM messages WHERE direction = 'in'").first<{ media: string }>();
    expect(row!.media).toContain("https://example.com/1");
  });

  it("asks for a detail at most twice, then moves on and marks it missing", async () => {
    const s = await setup();
    const again = { ...full, name: null, asking_about: "name" as const, reply: "What's your name?" };
    s.ai(again, again, again);
    await s.text("clogged sink");
    await s.text("why");
    await s.text("no");
    await s.wait(SECOND);
    expect(s.toCustomer().filter((t) => t === "What's your name?")).toHaveLength(2);
    expect(s.toOwner()[0]).toContain("Missing: name");
  });

  it("asks the next question itself if the AI forgets to", async () => {
    const s = await setup();
    s.ai({ problem: "Clogged sink", reply: "Got it." });
    await s.text("clogged sink");
    expect(s.toCustomer()[0]).toBe("Got it. What's your name?");
  });

  it("never lets a price or arrival time through", async () => {
    const s = await setup();
    s.ai({ ...askName, reply: "That's usually $150. What's your name?" });
    await s.text("how much for a clogged sink");
    expect(s.toCustomer()[0]).toBe("I can't give prices or times here, but Demo Plumbing will go over that with you. What's your name?");
  });

  it("stops asking when they just want a call", async () => {
    const s = await setup();
    s.ai({ problem: "Clogged sink", wants_call_now: true, reply: "Sure, I'll have them call you." });
    await s.text("just call me");
    await s.wait(SECOND);
    expect(s.toOwner()[0]).toContain("Missing: name, address");
  });

  it("tells the AI about photos", async () => {
    const s = await setup();
    s.ai(askName);
    await s.text("", [{ url: "https://example.com/1", contentType: "image/jpeg" }]);
    expect(s.inputs[0]!.transcript[0]!.text).toBe("[photo]");
  });
});

describe("not a new job", () => {
  it("says goodbye to a wrong number without bothering the owner", async () => {
    const s = await setup();
    s.ai({ kind: "not_a_lead", reply: "No problem, have a good one." }, { kind: "not_a_lead", reply: "Bye!" });
    await s.text("wrong number");
    await s.text("bye");
    await s.wait(HOUR);
    expect(s.toCustomer()).toHaveLength(1);
    expect(s.toOwner()).toHaveLength(0);
  });

  it("takes a short message from an existing customer and passes it on", async () => {
    const s = await setup();
    s.ai({ kind: "existing_customer", problem: "Shower is leaking again", asking_about: "address", reply: "What's your address?" },
      { kind: "existing_customer", name: "Sam", reply: "Thanks Sam, I'll pass this on." });
    await s.text("you fixed my shower and it's leaking again");
    expect(s.toCustomer()[0]).toBe("What's your name?"); // Not the address: only a name and message are needed.
    await s.text("Sam");
    await s.wait(SECOND);
    expect(s.toOwner()[0]).toContain("New message from a customer");
    expect(s.toOwner()[0]).not.toContain("Missing");
  });

  it("goes quiet after one neutral reply to abuse", async () => {
    const s = await setup();
    s.ai({ kind: "abusive", reply: "x" });
    await s.text("(abuse)");
    await s.text("(more abuse)");
    expect(s.toCustomer()).toHaveLength(1);
    expect(await s.lead()).toMatchObject({ kind: "abusive" });
  });
});

describe("timing and failures", () => {
  it("sends a partial lead after 15 quiet minutes", async () => {
    const s = await setup();
    s.ai(askName);
    await s.text("sink is clogged");
    await s.wait(14 * MINUTE);
    expect(s.toOwner()).toHaveLength(0);
    await s.wait(MINUTE);
    await s.wait(SECOND);
    expect(s.toOwner()[0]).toContain("New partial lead");
  });

  it("holds ordinary summaries until 7am, including later corrections", async () => {
    const s = await setup("2026-07-15T02:00:00-04:00");
    s.ai({ ...full, reply: "Thanks!" }, { address: "14 Oak St", reply: "Updated, thanks." });
    await s.call();
    expect(s.toCustomer()).toHaveLength(1); // The first text still goes out at 2am.
    await s.text("everything");
    await s.text("sorry, 14 Oak St");
    await s.wait(4 * HOUR);
    expect(s.toOwner()).toHaveLength(0);
    await s.wait(HOUR);
    expect(s.toOwner()).toHaveLength(1);
    expect(s.toOwner()[0]).toContain("14 Oak St");
  });

  it("sends an update when a finished lead changes, but not for a thank-you", async () => {
    const s = await setup();
    s.ai({ ...full, reply: "Thanks!" }, { ...full, reply: "" }, { ...full, address: "14 Oak St", reply: "Updated." });
    await s.text("everything");
    await s.wait(SECOND);
    await s.text("thanks");
    await s.wait(SECOND);
    expect(s.toOwner()).toHaveLength(1);
    await s.text("actually 14 Oak St");
    await s.wait(SECOND);
    expect(s.toOwner()[1]).toContain("Updated lead");
  });

  it("ignores repeat calls while a conversation is open, and starts fresh after 24 hours", async () => {
    const s = await setup();
    await s.call();
    await s.call();
    await s.wait(25 * HOUR);
    await s.call();
    expect(await s.outcomes()).toEqual(["texted", "ignored", "texted"]);
    expect(await s.count("conversations")).toBe(2);
  });

  it("starts a new lead when someone texts more than 24 hours later", async () => {
    const s = await setup();
    s.ai({ ...full, reply: "Thanks!" }, { problem: "Toilet runs", asking_about: "name", reply: "What's your name?" });
    await s.text("everything");
    await s.wait(25 * HOUR);
    await s.text("now my toilet runs");
    expect(await s.count("leads")).toBe(2);
    expect(s.inputs[1]!.transcript).toHaveLength(1);
  });

  it("hands over to the owner instead of texting forever", async () => {
    const s = await setup();
    s.ai({ ...full, reply: "Thanks!" }, ...Array.from({ length: 40 }, () => ({ ...full, reply: "ok" })));
    for (let i = 0; i < 30; i++) await s.text("ok");
    expect(s.toCustomer()).toHaveLength(MAX_REPLIES);
    expect(s.toOwner().at(-1)).toContain("needs a person");
  });

  it("doesn't chase someone who never replies", async () => {
    const s = await setup();
    await s.call();
    await s.wait(20 * HOUR);
    expect(s.toCustomer()).toHaveLength(1);
    expect(s.toOwner()).toHaveLength(0);
  });

  it("handles duplicate webhooks once, even at the same moment", async () => {
    const s = await setup();
    s.ai(askName);
    await Promise.all([s.call("CA-same"), s.call("CA-same")]);
    await Promise.all([s.receive("clogged sink", "SM-same"), s.receive("clogged sink", "SM-same")]);
    await s.wait(5 * SECOND);
    await s.receive("clogged sink", "SM-same");
    await s.wait(5 * SECOND);
    expect(s.toCustomer()).toHaveLength(2);
    expect(await s.count("calls")).toBe(1);
  });

  it("uses the fallback text and forwards the message when the AI is down", async () => {
    const s = await setup();
    s.ai(new Error("down"), new Error("down"));
    await s.text("clogged sink");
    await s.text("hello?");
    expect(s.toCustomer()).toEqual(["Thanks, I've passed your message to Demo Plumbing and they'll get back to you."]);
    expect(s.toOwner()[0]).toContain("clogged sink");
    expect(s.toOwner()[1]).toContain("hello?");
  });

  it("retries a reply that failed to send", async () => {
    const s = await setup();
    s.ai(askName, askName);
    s.failSends = 1;
    await s.text("clogged sink");
    expect(s.toCustomer()).toHaveLength(0);
    await s.wait(2 * MINUTE);
    expect(s.toCustomer()).toHaveLength(1);
  });
});
