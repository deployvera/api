import assert from "node:assert/strict";
import { validateBehaviorBatch, behaviorEnabled, cleanPath } from "./visitor-behavior.js";

const s = "22222222-2222-4222-8222-222222222222";
const id = (n) => `11111111-1111-4111-8111-11111111111${n}`;
const base = { consent: true, policyVersion: "measurement-2026-12-08", sessionId: s };

const rows = validateBehaviorBatch({ ...base, events: [
  { id: id(1), type: "page_view", path: "/tr?utm=x", device: "mobile", returning: true, source: "google", medium: "organic", lang: "tr" },
  { id: id(2), type: "click", path: "/pricing", element: "[data-track=cta-signup]", x: 40, y: 12, device: "desktop" },
  { id: id(3), type: "page_leave", path: "/pricing", durationMs: 4200, depth: 80 },
  { id: id(4), type: "goal", path: "/register", element: "signup_completed" },
  { id: id(5), type: "page_view", path: "/clientarea/services" },
  { id: id(6), type: "page_view", path: "/login" },
] });
assert.equal(rows.length, 4, "panel ve kimlik doğrulama yolları atlanır");
assert.equal(rows[0].path, "/tr");
assert.equal(rows[0].is_returning, true);
assert.equal(rows[1].x_pct, 40);
assert.ok(rows.every((r) => !("ip" in r) && !("user_id" in r)));

for (const bad of [
  { ...base, consent: false, events: [] },
  { ...base, policyVersion: "old", events: [{ id: id(1), type: "page_view", path: "/" }] },
  { ...base, sessionId: "x", events: [{ id: id(1), type: "page_view", path: "/" }] },
  { ...base, events: [] },
  { ...base, events: Array.from({ length: 51 }, () => ({ id: id(1), type: "page_view", path: "/" })) },
  { ...base, events: [{ id: id(1), type: "keypress", path: "/" }] },
  { ...base, events: [{ id: id(1), type: "click", path: "/", element: "hello world, my name is Ali!", x: 1, y: 1 }] },
  { ...base, events: [{ id: id(1), type: "click", path: "/", element: "a", x: 101, y: 1 }] },
  { ...base, events: [{ id: id(1), type: "goal", path: "/register", element: "other" }] },
  { ...base, events: [{ id: id(1), type: "page_leave", path: "/", durationMs: 9e9, depth: 10 }] },
]) assert.throws(() => validateBehaviorBatch(bad));

assert.equal(cleanPath("/tiramisu/users"), null);
assert.equal(cleanPath("/register?x=1"), "/register");
assert.equal(behaviorEnabled({}), false);
assert.equal(behaviorEnabled({ VISITOR_BEHAVIOR_ENABLED: "true" }), true);
console.log("✓ visitor behavior batch validation and privacy allowlist passed");

// Rapor: hosting_app ham tablolara SELECT yetkisine sahip değildir; API yalnız SECURITY DEFINER fonksiyonu çağırmalıdır.
import { readFileSync } from "node:fs";
const dbSrc = readFileSync(new URL("./visitor-behavior-db.js", import.meta.url), "utf8");
const m176 = readFileSync(new URL("../../db/176_fix_visitor_behavior_report.sql", import.meta.url), "utf8");
assert.doesNotMatch(dbSrc, /FROM\s+(product_journey_events|visitor_behavior_events)/i);
assert.match(m176, /'firstDeploys'/);
assert.match(m176, /GRANT EXECUTE ON FUNCTION behavior_admin_report\(uuid, timestamptz, text, text\) TO hosting_app/);
console.log("✓ behavior report reads only through the SECURITY DEFINER function");

{
  // Regresyon: JSON.stringify(...)::jsonb çift kodlanır; davranış olayları hiç yazılmıyordu.
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("./visitor-behavior-db.js", import.meta.url), "utf8");
  assert.ok(/behavior_record_events\(\$\{sql\.json\(events\)\}\)/.test(source), "olaylar sql.json ile gönderilir");
  assert.ok(!/JSON\.stringify\(events\)\}::jsonb/.test(source), "JSON.stringify(...)::jsonb kullanılmaz (çift kodlama)");
  console.log("✓ davranış olayları jsonb olarak çift kodlanmadan gönderilir");
}
