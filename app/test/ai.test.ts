import { describe, expect, it } from "vitest";
import { createBrain, type AiEnv, type AiInput } from "../src/ai.ts";
import { setup } from "./helpers.ts";

const answer = {
  danger: false, emergency: false, wants_opt_out: false, wants_call_now: false, kind: "job", name: null, address: null,
  problem: "Clogged sink", urgency: null, callback_time: null, owner_note: null, asking_about: "name", reply: "What's your name?",
};
const keys = { OPENROUTER_API_KEY: "or-test", ANTHROPIC_API_KEY: "claude-test" };

async function ask(env: AiEnv, text = JSON.stringify(answer)) {
  const { deps } = await setup();
  let request!: Request;
  const brain = createBrain(env, async (url, init) => {
    request = new Request(url as string, init as RequestInit);
    return Response.json({
      id: "m", type: "message", role: "assistant", model: "m", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text }],
    });
  });
  const input = { config: deps.config, lead: {}, state: "open", localNow: "", canAsk: [], transcript: [] } as unknown as AiInput;
  const turn = await brain(input);
  return { turn, url: request.url, headers: request.headers, body: await request.json<{ model: string }>() };
}

describe("the AI switch", () => {
  it("sends to OpenRouter with only the OpenRouter key", async () => {
    const r = await ask({ AI_PROVIDER: "openrouter", ...keys });
    expect(r.url).toBe("https://openrouter.ai/api/v1/messages");
    expect(r.headers.get("authorization")).toBe("Bearer or-test");
    expect(r.body.model).toBe("anthropic/claude-haiku-5.5");
    expect(r.turn).toEqual(answer);
  });

  it("sends to Claude with only the Claude key", async () => {
    const r = await ask({ AI_PROVIDER: "claude", ...keys });
    expect(r.url).toBe("https://api.anthropic.com/v1/messages");
    expect(r.headers.get("authorization")).toBe("Bearer claude-test");
    expect(r.body.model).toBe("claude-haiku-5-5");
    expect(r.turn).toEqual(answer);
  });

  it("asks both for exactly the same thing", async () => {
    const [a, b] = [await ask({ AI_PROVIDER: "openrouter", ...keys }), await ask({ AI_PROVIDER: "claude", ...keys })];
    expect({ ...a.body, model: "" }).toEqual({ ...b.body, model: "" });
  });

  it("rejects an answer in the wrong shape", async () => {
    await expect(ask({ AI_PROVIDER: "openrouter", ...keys }, '{"reply":"hi"}')).rejects.toThrow();
  });

  it("says clearly what is wrong with the settings", () => {
    expect(() => createBrain({ AI_PROVIDER: "claude", OPENROUTER_API_KEY: "x" })).toThrow("ANTHROPIC_API_KEY is not set");
    expect(() => createBrain({ AI_PROVIDER: "gpt" })).toThrow('must be "openrouter" or "claude"');
  });
});
