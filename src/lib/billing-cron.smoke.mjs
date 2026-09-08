import assert from "node:assert/strict";
import sql from "../config/db.js";
import redisClient from "../config/redis.js";
import { withBillingCycleLock } from "./billing-cron.js";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  const first = withBillingCycleLock(async () => {
    await delay(250);
    return "first";
  });
  await delay(50);
  const second = withBillingCycleLock(async () => "second");
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(firstResult.acquired, true);
  assert.equal(firstResult.result, "first");
  assert.equal(secondResult.acquired, false);
  assert.equal(secondResult.result, null);
  console.log("✓ paralel faturalama döngülerinden yalnızca biri kilidi aldı");
} finally {
  await Promise.all([sql.end(), redisClient.quit()]);
}
