import assert from "node:assert/strict";
import { prepareSetupCheckout } from "./paddle-billing.js";

const env = { PADDLE_ENABLED: "true", PADDLE_ENV: "sandbox", PADDLE_API_KEY: "pdl_sdbx_x", PADDLE_CLIENT_TOKEN: "test_x", PADDLE_WEBHOOK_SECRET: "pdl_ntfset_x" };
const user = "11111111-1111-4111-8111-111111111111";

await assert.rejects(prepareSetupCheckout(user, { packageId: "golive", agreementsAccepted: true }, { env: {}, findPriceId: async () => "pri_x" }), { code: "PADDLE_NOT_CONFIGURED" });
await assert.rejects(prepareSetupCheckout(user, { packageId: "golive", agreementsAccepted: false }, { env, findPriceId: async () => "pri_x" }), { code: "AGREEMENTS_REQUIRED" });
await assert.rejects(prepareSetupCheckout(user, { packageId: "unknown", agreementsAccepted: true }, { env, findPriceId: async () => "pri_x" }), { code: "SETUP_PACKAGE_NOT_FOUND" });
await assert.rejects(prepareSetupCheckout(user, { packageId: "golive", agreementsAccepted: true }, { env, findPriceId: async () => null }), { code: "PADDLE_PRICE_NOT_CONFIGURED" });
console.log("✓ setup checkout guards: not configured, agreements, unknown package, missing price");
