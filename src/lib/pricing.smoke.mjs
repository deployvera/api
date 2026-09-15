import assert from "node:assert/strict";
import { priceForBillingCycle } from "./services.js";
import { currencyForCountry, normalizeIdentityDocument } from "./billing-region.js";

const standard = { monthly_price: "249.00", yearly_price: "189.00" };

assert.equal(priceForBillingCycle(standard, "MONTHLY"), 249);
assert.equal(priceForBillingCycle(standard, "YEARLY"), 2268);
const international = { ...standard, monthly_price_usd: "12.00", yearly_price_usd: "9.00" };
assert.equal(priceForBillingCycle(international, "MONTHLY", "USD"), 12);
assert.equal(priceForBillingCycle(international, "YEARLY", "USD"), 108);
assert.equal(currencyForCountry("Türkiye"), "TRY");
assert.equal(currencyForCountry("Germany"), "USD");
assert.equal(normalizeIdentityDocument("ab-12 34"), "AB1234");
console.log("✓ yıllık fiyat 12 aylık dönem toplamına dönüştürülüyor");
