import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  checkPushBuildCap, parsePushBuildCap, pushRateLimitedNote, DEFAULT_PUSH_BUILD_DAILY_CAP, PUSH_RATE_LIMITED_ACTION,
} from "./push-build-cap.js";

const quiet = { warn() {} };
function harness(state, { cap = 100, loadFails = false, notify = true, recordFails = false } = {}) {
  const calls = { events: [], alerts: [] };
  const args = {
    cap, logger: quiet,
    loadState: async () => { if (loadFails) throw new Error("db down"); return state; },
    recordLimitedEvent: async (note) => { if (recordFails) throw new Error("insert failed"); calls.events.push(note); },
    ...(notify ? { notifyAdmin: async (info) => { calls.alerts.push(info); } } : {}),
  };
  return { args, calls };
}

// env parser
assert.equal(parsePushBuildCap(undefined), 100);
assert.equal(parsePushBuildCap(""), 100);
assert.equal(parsePushBuildCap("abc"), 100);
assert.equal(parsePushBuildCap("12.5"), 100);
assert.equal(parsePushBuildCap("1e3"), 100);
assert.equal(parsePushBuildCap("50"), 50);
assert.equal(parsePushBuildCap(" 250 "), 250);
assert.equal(parsePushBuildCap("0"), null);
assert.equal(parsePushBuildCap("-5"), null);
assert.equal(parsePushBuildCap("99999999999999999999"), 100);
assert.equal(DEFAULT_PUSH_BUILD_DAILY_CAP, 100);

// under cap
{ const h = harness({ capped: true, pushCount: 99 }); const r = await checkPushBuildCap(h.args);
  assert.deepEqual(r, { allowed: true, reason: "under-cap" }); assert.equal(h.calls.events.length, 0); }
// at cap (100 existing push builds -> the 101st is skipped)
{ const h = harness({ capped: true, pushCount: 100, recentlyLimited: false, customerEmail: "a@b.c" });
  const r = await checkPushBuildCap(h.args);
  assert.equal(r.allowed, false); assert.equal(h.calls.events.length, 1); assert.equal(h.calls.alerts.length, 1);
  assert.equal(h.calls.alerts[0].pushCount, 100); assert.equal(h.calls.alerts[0].cap, 100);
  assert.match(h.calls.events[0], /günlük otomatik dağıtım sınırı/); assert.match(h.calls.events[0], /Elle dağıtım/); assert.match(h.calls.events[0], /24 saat/); }
// over cap
{ const h = harness({ capped: true, pushCount: 340, recentlyLimited: false }); assert.equal((await checkPushBuildCap(h.args)).allowed, false); }
// once-per-hour event rule: no new event, build still skipped
{ const h = harness({ capped: true, pushCount: 150, recentlyLimited: true }); const r = await checkPushBuildCap(h.args);
  assert.equal(r.allowed, false); assert.equal(h.calls.events.length, 0); }
// paid / non-capped account untouched even with huge count
{ const h = harness({ capped: false, pushCount: 5000 }); const r = await checkPushBuildCap(h.args);
  assert.deepEqual(r, { allowed: true, reason: "not-capped" }); assert.equal(h.calls.events.length, 0); assert.equal(h.calls.alerts.length, 0); }
// disabled cap never even queries
{ let loaded = false; const r = await checkPushBuildCap({ cap: null, loadState: async () => { loaded = true; }, recordLimitedEvent: async () => {} });
  assert.equal(r.allowed, true); assert.equal(loaded, false); }
// count query failure fails open
{ const h = harness(null, { loadFails: true }); const r = await checkPushBuildCap(h.args);
  assert.deepEqual(r, { allowed: true, reason: "count-failed" }); assert.equal(h.calls.events.length, 0); }
// event write failure / missing notifier must not throw and still skip the build
{ const h = harness({ capped: true, pushCount: 100 }, { recordFails: true, notify: false }); assert.equal((await checkPushBuildCap(h.args)).allowed, false); }
{ const args = { cap: 100, logger: quiet, loadState: async () => ({ capped: true, pushCount: 100 }), recordLimitedEvent: async () => {},
    notifyAdmin: async () => { throw new Error("smtp"); } };
  assert.equal((await checkPushBuildCap(args)).allowed, false); }
// custom cap
{ const h = harness({ capped: true, pushCount: 5 }, { cap: 5 }); assert.equal((await checkPushBuildCap(h.args)).allowed, false); }
assert.ok(pushRateLimitedNote(7).includes("(7)"));
assert.equal(PUSH_RATE_LIMITED_ACTION, "PUSH_RATE_LIMITED");

// wiring + migration guards (source-level, like the other smoke suites)
const src = readFileSync(new URL("./deployments.js", import.meta.url), "utf8");
assert.equal((src.match(/await pushBuildAllowed\(/g) || []).length, 3, "GitHub push, Gitea push and push recovery are gated");
for (const fn of ["deployGitHubPush", "deployGiteaPush", "recoverMissedGitHubPushes"]) {
  const body = src.slice(src.indexOf(`export async function ${fn}`));
  assert.ok(body.indexOf("pushBuildAllowed(") < body.indexOf("coolify.triggerDeploy("), `${fn}: cap runs before the build is triggered`);
}
const manual = src.slice(src.indexOf("export async function deploy(userId"), src.indexOf("export async function deploy(userId") + 900);
assert.ok(!manual.includes("pushBuildAllowed"), "manual deploy is not capped");
const migration = readFileSync(new URL("../../db/203_push_build_daily_cap.sql", import.meta.url), "utf8");
assert.match(migration, /'PUSH_RATE_LIMITED'/);
assert.match(migration, /CREATE INDEX IF NOT EXISTS deployment_events_push_cap_idx[\s\S]*WHERE action = 'DEPLOY'/);
assert.ok(!/\b(TRUNCATE|DELETE FROM)\b/i.test(migration));
assert.match(readFileSync(new URL("../../.env.example", import.meta.url), "utf8"), /^PUSH_BUILD_DAILY_CAP=100$/m);
console.log("✓ push build daily cap: decision rules, fail-open, once-per-hour event, wiring and migration guards");
