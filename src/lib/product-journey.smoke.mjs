import assert from "node:assert/strict";
import { PRODUCT_JOURNEY_STEPS, validateJourneyEvent } from "./product-journey.js";

assert.equal(PRODUCT_JOURNEY_STEPS.length, 25);
assert.equal(new Set(PRODUCT_JOURNEY_STEPS).size, 25);
const valid = {
  consent: true, policyVersion:"measurement-2026-12-08",
  id: "11111111-1111-4111-8111-111111111111",
  sessionId: "22222222-2222-4222-8222-222222222222",
  step: "deployment_creation",
  state: "completed",
  durationMs: 1250,
};
assert.deepEqual(validateJourneyEvent(valid), {
  id: valid.id, sessionId: valid.sessionId, step: valid.step, state: valid.state, durationMs: 1250,
});
for (const invalid of [
  { ...valid, consent: false },
  { ...valid, policyVersion: undefined },
  { ...valid, policyVersion: "obsolete" },
  { ...valid, step: "password_typed" },
  { ...valid, state: "clicked" },
  { ...valid, durationMs: 3_600_001 },
  { ...valid, id: "not-a-uuid" },
]) assert.throws(() => validateJourneyEvent(invalid));

console.log("✓ product journey allowlist and validation passed");

