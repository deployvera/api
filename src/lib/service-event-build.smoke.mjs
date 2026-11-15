import assert from "node:assert/strict";
const { serviceEventBuild } = await import("./deployments.js");
const at = new Date("2026-11-15T10:00:00Z");
const failed = serviceEventBuild({ status: "FAILED", action: "DEPLOY", created_at: at, finished_at: new Date(at.getTime() + 5000),
  detail: "Error: connect ECONNREFUSED 10.0.0.5:5432" }, "event:abc");
assert.equal(failed.status, "failed");
assert.deepEqual(failed.failureDiagnosis, { code: "database_unreachable", confidence: "detected" });
assert.equal(failed.durationSeconds, 5);
const unknown = serviceEventBuild({ status: "FAILED", action: "DEPLOY", created_at: at, detail: "boom" }, "event:abc");
assert.equal(unknown.failureDiagnosis.code, "unknown");
const ok = serviceEventBuild({ status: "SUCCEEDED", action: "DEPLOY", created_at: at, detail: null }, "event:abc");
assert.equal(ok.status, "finished"); assert.equal(ok.failureDiagnosis, null); assert.equal(ok.startupWarning, null);
console.log("✓ SERVICE işlem kaydı başarısızsa failureDiagnosis döner (APPLICATION ile aynı biçim)");
process.exit(0);
