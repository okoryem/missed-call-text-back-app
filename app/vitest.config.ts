import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const app = {
  test: { name: "app", include: ["test/*.test.ts"] },
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Made-up keys, so a test can never use the real ones in .dev.vars.
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("migrations"),
          OPENROUTER_API_KEY: "test", ANTHROPIC_API_KEY: "test",
          TWILIO_ACCOUNT_SID: "ACtest", TWILIO_AUTH_TOKEN: "test-token",
          LEADS_PASSWORD: "correct horse battery", TWILIO_NUMBER: "+15555550199", PUBLIC_URL: "https://example.com",
        },
      },
    })),
  ],
};
const demo = {
  test: { name: "demo", include: ["test/demo/*.test.ts"] },
  plugins: [cloudflareTest({
    wrangler: { configPath: "./wrangler.demo.jsonc" },
    miniflare: { bindings: { OPENROUTER_API_KEY: "test", ANTHROPIC_API_KEY: "test" } },
  })],
};

export default defineConfig({ test: { projects: [app, demo] } });
