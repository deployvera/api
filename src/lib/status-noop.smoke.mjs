import assert from "node:assert/strict";
import { isNoopStatusChange } from "./status-noop.js";

const transitional = new Set(["QUEUED", "BUILDING", "STARTING"]);
const check = (before, status, extra = {}) => isNoopStatusChange(before, status, extra, { transitional });
const live = { status: "LIVE", last_error: null, latest_build: { id: 1 } };

assert.equal(check(live, "LIVE"), true);
assert.equal(check(live, "STOPPED"), false);
assert.equal(check({ ...live, last_error: "x" }, "LIVE"), false);
assert.equal(check(live, "LIVE", { lastError: "runtime_unhealthy" }), false);
assert.equal(check(live, "LIVE", { deployedAt: new Date() }), false);
assert.equal(check(null, "LIVE"), false);
// Geçiş durumunda eski build kaydı silinecekse yazma gerekir; preserveAttempt ile gerekmez.
const building = { status: "BUILDING", last_error: null, latest_build: { id: 2 } };
assert.equal(check(building, "BUILDING"), false);
assert.equal(check(building, "BUILDING", { preserveAttempt: true }), true);
assert.equal(check({ ...building, latest_build: null }, "BUILDING"), true);
console.log("status-noop smoke: ok");
