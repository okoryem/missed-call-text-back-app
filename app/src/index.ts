import { liveDeps, type Env } from "./env.ts";
import { loadConfig } from "./config.ts";
import { handleLeadsPage } from "./leads-page.ts";
import { wakeScheduler } from "./scheduler.ts";
import { handleTwilio } from "./webhooks.ts";

export { Scheduler } from "./scheduler.ts";

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/leads" || pathname.startsWith("/leads/")) return handleLeadsPage(request, env, loadConfig(env));
    if (pathname.startsWith("/twilio/")) {
      const response = await handleTwilio(request, env, liveDeps(env)).catch((error) => {
        console.error("Webhook failed", error);
        return new Response("Error", { status: 500 });
      });
      // Even after an error: the text may be saved with its reply still to send.
      if (response.status !== 403 && response.status !== 404) await wakeScheduler(env);
      return response;
    }
    if (pathname === "/") return Response.redirect(new URL("/leads", request.url).href, 302);
    return new Response("Not found", { status: 404 });
  },
  // A safety net in case the timer was ever missed.
  async scheduled(_event, env): Promise<void> {
    await wakeScheduler(env);
  },
} satisfies ExportedHandler<Env>;
