import assert from "node:assert/strict";
import { behaviorReportKey, behaviorReportQuery, journeyReportKey, reportDays } from "./report-query.js";

// Gün: yalnız izinli pencereler; gerisi 30.
for (const ok of [7, 14, 30, 90]) { assert.equal(reportDays(ok), ok); assert.equal(reportDays(String(ok)), ok); }
for (const bad of [undefined, null, "", "abc", 0, -7, 31, 365, 7.5, ["x", "y"], {}]) assert.equal(reportDays(bad), 30);

// Davranış sorgusu: yol "/" ile başlamalı ve en çok 200 karakter; cihaz izinli listeden.
assert.deepEqual(behaviorReportQuery({ days: "7", path: "/pricing", device: "mobile" }), { days: 7, path: "/pricing", device: "mobile" });
assert.deepEqual(behaviorReportQuery({}), { days: 30, path: null, device: null });
assert.deepEqual(behaviorReportQuery(), { days: 30, path: null, device: null });
assert.equal(behaviorReportQuery({ path: "pricing" }).path, null);
assert.equal(behaviorReportQuery({ path: `/${"a".repeat(200)}` }).path, null);
assert.equal(behaviorReportQuery({ path: ["/a", "/b"] }).path, null);
assert.equal(behaviorReportQuery({ device: "watch" }).device, null);
assert.equal(behaviorReportQuery({ device: ["mobile"] }).device, null);

// Anahtarlar normalleştirilmiş değerlerden kurulur: geçersiz girdi yeni önbellek kaydı açamaz.
assert.equal(journeyReportKey("14"), "journey:14");
assert.equal(journeyReportKey("9999"), journeyReportKey(undefined));
assert.equal(behaviorReportKey({ days: "30" }), behaviorReportKey({ days: "abc", device: "watch", path: "no-slash" }));
assert.notEqual(behaviorReportKey({ path: "/a" }), behaviorReportKey({ path: "/b" }));
assert.notEqual(behaviorReportKey({ device: "mobile" }), behaviorReportKey({ device: "desktop" }));
// Cihaz ve yol ayrı alanlarda: "/mobile" yolu ile mobile cihazı aynı anahtara düşmez.
assert.notEqual(behaviorReportKey({ path: "/mobile" }), behaviorReportKey({ device: "mobile" }));

console.log("✓ report query: day windows, behavior filters and cache keys are normalized");
