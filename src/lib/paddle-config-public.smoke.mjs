// K1: GET /payments/paddle/config (kimlik doğrulamasız) yanıtı indirim kodunu sızdırmamalı.
process.env.ENCRYPTION_KEY ||= "0".repeat(64);
const assert = (await import("node:assert/strict")).default;
const { getPaddleClientConfig } = await import("./paddle-billing.js");
const { resolveUpgradeDiscountCode } = await import("./upgrade-discount.js");

const env = { PADDLE_ENABLED: "true", PADDLE_CLIENT_TOKEN: "test_clienttoken", PADDLE_ENV: "sandbox" };
const cfg = await getPaddleClientConfig({ env, db: async () => [] });
assert.equal(cfg.upgradeOffer.active, true);
assert.deepEqual(Object.keys(cfg.upgradeOffer).sort(), ["active", "endsAt", "percent", "scope"]);
assert.doesNotMatch(JSON.stringify(cfg), /TM40HZD7AM/, "paddle config yanıtında indirim kodu geçmemeli");

const custom = await getPaddleClientConfig({ env: { ...env, UPGRADE_DISCOUNT_CODE: "SECRET99" }, db: async () => [] });
assert.equal("code" in custom.upgradeOffer, false);
assert.doesNotMatch(JSON.stringify(custom), /SECRET99/);

// Resolve yolu değişmedi: kod girilen checkout hâlâ çözülür.
assert.equal(resolveUpgradeDiscountCode("secret99", { UPGRADE_DISCOUNT_CODE: "SECRET99" }), "SECRET99");
console.log("paddle-config-public smoke passed");
