import { createHash } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const hash = (key: string) => createHash("sha256").update(key).digest("hex");

// Tests bring their own bindings so they never depend on a local .dev.vars file.
const PARTNERS = JSON.stringify({
  [hash("pk_test_partner_a_7f3k")]: { partner_id: "partner-a", retailers: ["R1", "R2"] },
  [hash("pk_test_partner_b_9q2m")]: { partner_id: "partner-b", retailers: ["R3"] },
});

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: { bindings: { PARTNERS, ORIGIN_TIMEOUT_MS: "200" } },
    }),
  ],
});
