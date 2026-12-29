// The public demo and the local simulator: the app's real conversation logic, AI and leads page,
// with pretend calls and texts. It is separate from the live app, which starts at src/index.ts.
import type { AiEnv } from "../src/ai.ts";
import type { loadConfig } from "../src/config.ts";
import type { Limits } from "./limits.ts";
import page from "./page.html";
import type { Visitor } from "./visitor.ts";

export { Limits } from "./limits.ts";
export { Visitor } from "./visitor.ts";

export type DemoEnv = AiEnv & Parameters<typeof loadConfig>[0] & {
  VISITORS: DurableObjectNamespace<Visitor>;
  LIMITS: DurableObjectNamespace<Limits>;
};

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const id = /(?:^|; )visitor=([0-9a-f-]{36})(?:;|$)/.exec(request.headers.get("cookie") ?? "")?.[1];

    if (request.method === "GET" && url.pathname === "/") {
      const secure = url.protocol === "https:" ? "; Secure" : "";
      return new Response(page, { headers: {
        "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        ...(!id && { "set-cookie": `visitor=${crypto.randomUUID()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secure}` }),
      } });
    }
    const isLeads = url.pathname === "/leads" || url.pathname.startsWith("/leads/");
    // Other websites can't send JSON here without permission, so this keeps them out.
    const isAction = request.method === "POST" && request.headers.get("content-type") === "application/json";
    if (!isLeads && !isAction) return new Response("Not found", { status: 404 });
    if (!id) {
      return isLeads ? new Response(null, { status: 303, headers: { location: "/" } })
        : Response.json({ error: "Reload this page to start. The demo needs cookies to keep your chat private." }, { status: 400 });
    }
    if (Number(request.headers.get("content-length") ?? 0) > 10_000) return Response.json({ error: "That's too long." }, { status: 413 });
    return env.VISITORS.getByName(id).fetch(request);
  },
} satisfies ExportedHandler<DemoEnv>;
