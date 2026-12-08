import assert from "node:assert/strict";
import { startFakeGlitchTip } from "./fake-glitchtip.mjs";
import { createGlitchTipClient } from "./client.js";
import { parseUsageQuery, readUsageRows, buildUsageReport, mapLimited, USAGE_CONCURRENCY } from "./usage.js";
import { createRealData } from "../../../scripts/ops/lib/admin-mcp-data.mjs";
import { assertNoSensitiveKeys, TOOLS } from "../../../scripts/ops/admin-mcp.mjs";

const BOT = "bot-token-for-tests";
const fake = await startFakeGlitchTip({ token: BOT });
const client = createGlitchTipClient({ adminUrl: fake.url, botToken: BOT, timeoutMs: 500 });

// Üç hizmet: biri sorunlu, biri boş, biri GlitchTip'te yok (404 -> usage null).
const seed = async (name) => {
  const org = (await client.createOrganization(name)).slug;
  const team = (await client.createTeam(org, "default")).slug;
  const project = await client.createProject(org, team, { name: "p" });
  return { org, project: project.slug };
};
const a = await seed("org-a");
const b = await seed("org-b");
const recent = new Date().toISOString();
fake.seedIssue(a.org, a.project, { count: "7", lastSeen: recent });
fake.seedIssue(a.org, a.project, { count: "5", lastSeen: "2020-01-01T00:00:00Z" });
fake.seedIssue(a.org, a.project, { count: "1", lastSeen: recent, status: "resolved" }); // sayılmaz

const dbRows = [
  { service_id: "s1", service_label: "Shop", email: "alice@acme.io", plan_id: "container-pro", is_trial: false, service_status: "ACTIVE", tracking_status: "active", enabled_at: new Date("2026-12-07T10:00:00Z"), org_slug: a.org, project_slug: a.project },
  { service_id: "s2", service_label: "Blog", email: "bob@acme.io", plan_id: "container-basic", is_trial: true, service_status: "ACTIVE", tracking_status: "suspended", enabled_at: new Date("2026-11-01T10:00:00Z"), org_slug: b.org, project_slug: b.project },
  { service_id: "s3", service_label: "Gone", email: "carol@acme.io", plan_id: "container-standard", is_trial: false, service_status: "ACTIVE", tracking_status: "active", enabled_at: new Date("2026-11-02T10:00:00Z"), org_slug: "missing-org", project_slug: "nope" },
];
const totalsRow = { enabled_count: 3, active_count: 2, suspended_count: 1, enabled_last_7d: 1, by_plan: { "container-pro": 1, "container-basic": 1, "container-standard": 1 } };

// sahte etiketli-şablon sql: db/230 fonksiyonlarını taklit eder; çağrıları kaydeder
const calls = [];
const makeSql = () => {
  const tag = async (strings, ...values) => {
    const text = strings.join("?");
    calls.push({ text, values });
    if (/error_tracking_admin_totals/.test(text)) return [totalsRow];
    if (/error_tracking_admin_list/.test(text)) return dbRows.slice(values[1], values[1] + values[0]);
    throw new Error(`beklenmeyen sorgu: ${text}`);
  };
  tag.begin = async (mode, fn) => { assert.equal(mode, "read only"); return fn(tag); };
  return tag;
};

// ---- sorgu doğrulama
assert.deepEqual(parseUsageQuery({}), { limit: 50, offset: 0, usage: true });
assert.deepEqual(parseUsageQuery({ limit: "9999", offset: "-3", usage: "0" }), { limit: 100, offset: 0, usage: false });
assert.equal(parseUsageQuery({ limit: "abc" }).limit, 50);

// ---- yönetici ucu biçimi: tam e-posta, kullanım var, sayfalama
const q = { limit: 50, offset: 0, usage: true };
const full = await buildUsageReport(await readUsageRows(makeSql(), q), { client, contact: (email) => ({ email }) }, q);
assert.deepEqual(full.totals, { enabled: 3, active: 2, suspended: 1, enabled_last_7d: 1, by_plan: totalsRow.by_plan });
assert.equal(full.services.length, 3);
assert.equal(full.services[0].email, "alice@acme.io");
assert.deepEqual(full.services[0].usage, { issues: 2, issues_active_24h: 1, events_30d: 12, approximate: true, truncated: false });
assert.deepEqual(full.services[1].usage, { issues: 0, issues_active_24h: 0, events_30d: 0, approximate: true, truncated: false });
assert.equal(full.services[2].usage, null, "GlitchTip'te olmayan proje -> null, hata yok");
assert.equal(full.services[0].enabled_at, "2026-12-07T10:00:00.000Z");
assert.equal(full.paging.has_more, false);
assert.equal(full.usage_source, "partial_or_unreachable");
const dump = JSON.stringify(full);
for (const secret of ["pub1", BOT, "victim@example.com", "hunter2", "org-a", "key_public", "dsn"]) assert.ok(!dump.includes(secret), `sızıntı: ${secret}`);

// ---- sayfalama
const page = await buildUsageReport(await readUsageRows(makeSql(), { limit: 2, offset: 0 }), { client: null, contact: (e) => ({ email: e }) }, { limit: 2, offset: 0 });
assert.equal(page.services.length, 2);
assert.equal(page.paging.has_more, true);
assert.equal(page.usage_source, "not_configured");
assert.ok(page.services.every((s) => s.usage === null), "yapılandırma yoksa usage null");

// ---- usage=false: GlitchTip'e hiç gidilmez
const before = fake.state.calls.length;
const skipped = await buildUsageReport(await readUsageRows(makeSql(), q), { client, withUsage: false, contact: (e) => ({ email: e }) }, q);
assert.equal(fake.state.calls.length, before);
assert.equal(skipped.usage_source, "skipped");

// ---- eşzamanlılık sınırı
let running = 0; let peak = 0;
await mapLimited(Array.from({ length: 12 }, (_, i) => i), USAGE_CONCURRENCY, async () => { running += 1; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 5)); running -= 1; });
assert.equal(peak, USAGE_CONCURRENCY);

// ---- zaman aşımı: bağlantı açık kalırsa usage null, rapor yine döner
fake.state.hang = /GET \/api\/0\/projects\/org-a\/.*\/issues\//;
const hung = await buildUsageReport(await readUsageRows(makeSql(), q), { client, timeoutMs: 150, contact: (e) => ({ email: e }) }, q);
assert.equal(hung.services[0].usage, null);
assert.equal(hung.services.length, 3);
fake.state.hang = null;

// ---- GlitchTip 500: usage null, hata ayrıntısı yanıtta yok
fake.state.failures.push({ match: /GET \/api\/0\/projects\/org-b\/.*\/issues\//, status: 500, times: 5 });
const failed = await buildUsageReport(await readUsageRows(makeSql(), q), { client, contact: (e) => ({ email: e }) }, q);
assert.equal(failed.services[1].usage, null);
assert.ok(!JSON.stringify(failed).includes("s3cr3t"));
fake.state.failures.length = 0;

// ---- sayfa dolu: truncated
for (let i = 0; i < 100; i += 1) fake.seedIssue(b.org, b.project, { count: "1", lastSeen: recent });
const big = await buildUsageReport(await readUsageRows(makeSql(), q), { client, contact: (e) => ({ email: e }) }, q);
assert.equal(big.services[1].usage.issues, 100);
assert.equal(big.services[1].usage.truncated, false, "tam 100 = son sayfa");
fake.seedIssue(b.org, b.project, { count: "1", lastSeen: recent });
const over = await buildUsageReport(await readUsageRows(makeSql(), q), { client, contact: (e) => ({ email: e }) }, q);
assert.equal(over.services[1].usage.truncated, true);
console.log("✓ usage: toplamlar, sayfalama, yaklaşık sayım, null düşüş, zaman aşımı, eşzamanlılık sınırı, sızıntı yok");

// ---- admin MCP aracı: maskeli iletişim, yasak alan yok, araç tanımı salt okunur
const def = TOOLS.find((t) => t.name === "error_tracking_usage");
assert.ok(def && def.annotations.readOnlyHint === true && def.annotations.destructiveHint === false);
const data = createRealData({ sql: makeSql(), getGlitchTipClient: async () => client, ping: async () => ({}), coolify: async () => ({}), actions: {} });
const mcp = await data.error_tracking_usage({ limit: 10 });
assertNoSensitiveKeys(mcp);
assert.equal(mcp.services[0].contact_masked, "al***@acme.io");
assert.ok(!JSON.stringify(mcp).includes("alice@acme.io"));
assert.equal(mcp.services[0].usage.events_30d, 12);
const off = await createRealData({ sql: makeSql(), getGlitchTipClient: async () => null, ping: async () => ({}), coolify: async () => ({}), actions: {} }).error_tracking_usage({});
assert.ok(off.services.every((s) => s.usage === null) && off.usage_source === "not_configured");
const dbOnly = calls.filter((c) => /error_tracking_admin_list/.test(c.text));
assert.ok(dbOnly.every((c) => c.values[0] <= 100), "liste üst sınırı");
console.log("✓ admin MCP error_tracking_usage: maskeli, salt okunur, GlitchTip yoksa null");

await fake.close();
