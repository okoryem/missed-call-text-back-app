import { describe, expect, it } from "vitest";
import { nextDaytime } from "../src/config.ts";
import { isDanger, isEmergency, isOptOut, makesPromise } from "../src/detect.ts";
import { setup } from "./helpers.ts";

describe("wording checks", () => {
  it.each(["STOP", "Stop.", "unsubscribe", "please stop", "leave me alone", "Quit texting me", "don\u2019t text me", "stop texting me!"])(
    "opts out: %s", (t) => expect(isOptOut(t)).toBe(true));
  it.each(["Can you stop by tomorrow?", "the water won't stop", "don't text me after 9", "how do I stop the leak", "need to cancel my appointment"])(
    "does not opt out: %s", (t) => expect(isOptOut(t)).toBe(false));

  it.each(["I smell gas", "smells like gas in here", "gas leak", "rotten egg smell", "carbon monoxide alarm going off", "CO alarm is beeping",
    "smoke coming from the heater", "outlet is sparking", "the water heater is on fire"])(
    "danger: %s", (t) => expect(isDanger(t)).toBe(true));
  it.each(["gas water heater is broken", "sink is clogged", "leak near the fireplace", "I need a smoke detector installed"])(
    "not danger: %s", (t) => expect(isDanger(t)).toBe(false));

  it("treats no heat as an emergency only in winter", async () => {
    const { deps: { config } } = await setup();
    expect(isEmergency("we have no heat", config, Date.parse("2026-01-15T12:00:00Z"))).toBe(true);
    expect(isEmergency("we have no heat", config, Date.parse("2026-07-15T12:00:00Z"))).toBe(false);
    expect(isEmergency("water everywhere lol", config, Date.parse("2026-07-15T12:00:00Z"))).toBe(true);
  });

  it.each(["It'll be $150", "around 200 dollars", "He'll be there at 3", "They will call you back within 30 minutes", "They're on their way",
    "Demo Plumbing will call you after 5 about the toilet", "They'll call you tomorrow",
    "What's the address where we should send someone?"])(
    "promise: %s", (t) => expect(makesPromise(t)).toBe(true));
  it.each(["When's the best time to call you back?", "I'll note after 5 as the best time", "Is it 12 Oak St?", "They'll call you back",
    "I'll pass along that after 5 is best"])(
    "not a promise: %s", (t) => expect(makesPromise(t)).toBe(false));

  it("holds texts from 9pm to 7am, across a clock change", () => {
    const next = (t: string) => new Date(nextDaytime(Date.parse(t), "America/New_York")).toISOString();
    expect(next("2026-07-15T20:59:00-04:00")).toBe("2026-07-16T00:59:00.000Z");
    expect(next("2026-07-15T21:00:00-04:00")).toBe("2026-07-16T11:00:00.000Z");
    expect(next("2026-03-07T23:00:00-05:00")).toBe("2026-03-08T11:00:00.000Z");
  });
});
