import assert from "node:assert/strict";
import { priceForBillingCycle } from "./services.js";

const standard = { monthly_price: "249.00", yearly_price: "189.00" };

assert.equal(priceForBillingCycle(standard, "MONTHLY"), 249);
assert.equal(priceForBillingCycle(standard, "YEARLY"), 2268);
console.log("✓ yıllık fiyat 12 aylık dönem toplamına dönüştürülüyor");
