import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { FEEDBACK_KINDS, FeedbackError, normalizeFeedback, redactFeedbackText } from "./mcp-feedback.js";
import { checkPatAccess } from "./personal-access-tokens.js";

const base = { kind: "bug", severity: "high", summary: "Deploy fails silently", details: "The deploy tool returned success but the build never started.", tool_name: "deploy", error_code: "BUILD_NOT_STARTED", client: "Claude", can_follow_up: true };

// sır temizleme
const dirty = redactFeedbackText("Bearer abcdefghijklmnop12 dvp_ABCDEFGHIJKL1234 token=abc123 PASSWORD=hunter2 DATABASE_URL=postgres://u:pw@h/db eyJabcdefghij.eyJabcdefghij.abcdefghijk ghp_FAKEFAKEFAKEFAKE0000 mail a.b@firma.com.tr");
for (const leak of ["abcdefghijklmnop12", "ABCDEFGHIJKL1234", "abc123", "hunter2", "u:pw@", "eyJabcdefghij", "ghp_FAKEFAKEFAKEFAKE0000", "a.b@firma.com.tr"]) assert.ok(!dirty.includes(leak), `sızıntı: ${leak} -> ${dirty}`);
assert.ok(redactFeedbackText("-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----").includes("[redacted private key]"));
console.log("✓ sır kalıpları, e-posta ve özel anahtar maskelenir");

// doğrulama
for (const kind of FEEDBACK_KINDS) assert.equal(normalizeFeedback({ ...base, kind }).kind, kind);
const rejects = (input, code) => assert.throws(() => normalizeFeedback(input), (e) => e instanceof FeedbackError && e.code === code, code);
rejects({ ...base, kind: "issue" }, "FEEDBACK_KIND_INVALID");
rejects({ ...base, severity: "critical" }, "FEEDBACK_SEVERITY_INVALID");
rejects({ ...base, summary: "ab" }, "FEEDBACK_SUMMARY_INVALID");
rejects({ ...base, details: "kısa" }, "FEEDBACK_DETAILS_INVALID");
rejects({ ...base, tool_name: "bad name!" }, "FEEDBACK_TOOL_INVALID");
rejects({ ...base, project_id: "not-a-uuid" }, "FEEDBACK_PROJECT_INVALID");
rejects({ ...base, details: "x".repeat(9000) }, "FEEDBACK_FIELD_TOO_LONG");
assert.equal(normalizeFeedback({ ...base, summary: "s".repeat(300).slice(0, 200) }).subject.length <= 160, true);
console.log("✓ tür, önem ve uzunluk doğrulaması");

// idempotency anahtarı: büyük/küçük harf ve boşluk önemsiz, tür/özet değişince farklı
const a = normalizeFeedback(base);
assert.equal(normalizeFeedback({ ...base, summary: "  DEPLOY   fails silently " }).hash, a.hash);
assert.notEqual(normalizeFeedback({ ...base, summary: "Another problem" }).hash, a.hash);
assert.notEqual(normalizeFeedback({ ...base, kind: "friction" }).hash, a.hash);
assert.match(a.body, /Araç: deploy/);
assert.ok(!a.body.includes("@"));
console.log("✓ tekilleştirme anahtarı kararlı");

// yetkisiz / kapsam
const pat = (scopes) => checkPatAccess({ method: "POST", baseUrl: "/api", routePath: "/mcp-feedback", scopes });
assert.equal(pat(["support"]).ok, true);
assert.equal(pat(["read", "deploy", "env"]).code, "PAT_SCOPE_MISSING");
console.log("✓ /mcp-feedback yalnız support kapsamıyla");

// migration: idempotent alanlar, hız sınırı ve denetim
const sql = await readFile(new URL("../../db/179_mcp_feedback.sql", import.meta.url), "utf8");
assert.match(sql, /ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'CUSTOMER'/);
assert.match(sql, /v_hour >= 5 OR v_day >= 20/);
assert.match(sql, /interval '24 hours'/);
assert.match(sql, /pg_advisory_xact_lock/);
assert.match(sql, /'mcp-feedback'/);
assert.match(sql, /ALTER TABLE mcp_feedback_events ENABLE ROW LEVEL SECURITY/);
assert.match(sql, /REVOKE ALL ON FUNCTION mcp_feedback_create/);
console.log("✓ db/179 hız sınırı, idempotency, RLS ve etiket kuralları");
