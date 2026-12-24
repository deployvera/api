import assert from "node:assert/strict";
import express from "express";

const { buildAdminContext, ADMIN_CONTEXT_LIMITS } = await import("./assistant-admin-context.js");
const { makeAssistantApi } = await import("./assistant-api.js");

const NOW = Date.parse("2026-11-25T12:00:00Z");
const ADMIN_ID = "11111111-1111-4111-8111-111111111111";

const users = Array.from({ length: 40 }, (_, i) => ({
  id: `u-${i}`, email: `musteri${i}@example.test`, name: "Ali", surname: `Veli${i}`, role: "user", status: "ACTIVE",
  email_verified: true, phone_verified: false, created_at: new Date(NOW - i * 86400000), service_count: i % 3,
  github_login: "ali", last_login_at: new Date(NOW), last_active_at: new Date(NOW), password_hash: "LEAK-HASH",
}));
const deployments = [
  { id: "d1", user_email: "a@example.test", name: "shop-api", status: "FAILED", last_error: "DATABASE_PASSWORD=hunter2hunter2 bağlanamadı",
    last_deployed_at: new Date(NOW), plan_id: "container-basic", repo_url: "https://x:ghp_SECRET@github.com/a/b.git" },
  { id: "d2", user_email: "b@example.test", name: "blog", status: "LIVE", last_error: null, last_deployed_at: new Date(NOW), plan_id: "free" },
  ...Array.from({ length: 20 }, (_, i) => ({ id: `f${i}`, user_email: "c@example.test", name: `bad-${i}`, status: "ERROR", last_error: "x".repeat(900) })),
];
const source = {
  counts: async () => ({ users: 40, active_users: 35, live_deployments: 12, failed_deployments: 21, revenue_month: "1500.50",
    outstanding: "200", secret_column: "LEAK" }),
  revenueMonths: async (months) => Array.from({ length: months }, (_, i) => ({ month: new Date(NOW - i * 30 * 86400000), currency: "TRY", paid_total: "100", invoice_count: 2 })),
  listUsers: async () => users,
  listDeployments: async () => deployments,
  listTickets: async () => [
    { number: 7, user_email: "a@example.test", subject: "Sitem açılmıyor <script>", priority: "HIGH", status: "OPEN", department: "TECH", updated_at: new Date(NOW) },
    { number: 6, user_email: "b@example.test", subject: "eski", priority: "LOW", status: "CLOSED", department: "TECH", updated_at: new Date(NOW) },
  ],
  audience: async (adminId) => {
    assert.equal(adminId, ADMIN_ID, "ülke raporu jetonun yöneticisiyle okunur");
    return { byCountry: [
      { country_code: "DE", country_name: "Germany", users: 3, verified: 2, active_services: 1, requests: 50, ip: "LEAK-IP" },
      { country_code: "TR", country_name: "Türkiye", users: 30, verified: 25, active_services: 12, requests: 900 },
    ] };
  },
  listInvoices: async () => [
    { number: "DV-1", user_email: "a@example.test", status: "UNPAID", total: "250.00", currency: "TRY", due_at: new Date(NOW), is_sandbox: false },
    { number: "DV-2", user_email: "b@example.test", status: "PAID", total: "99", currency: "TRY", due_at: new Date(NOW), is_sandbox: false },
    { number: "DV-3", user_email: "c@example.test", status: "OVERDUE", total: "10", currency: "USD", due_at: new Date(NOW), is_sandbox: true },
  ],
};

// İçerik: alan listesi, sınırlar, maskeleme.
const context = await buildAdminContext(source, NOW, console, ADMIN_ID);
const text = JSON.stringify(context);
assert.equal(context.generatedAt, new Date(NOW).toISOString());
assert.equal(context.counts.users, 40);
assert.equal(context.counts.revenueMonth, 1500.5);
assert.ok(!text.includes("LEAK"), "alan listesi dışı sütun sızmamalı");
assert.ok(!text.includes("hunter2"), "hata metni maskelenmeli");
assert.ok(!text.includes("ghp_SECRET") && !text.includes("repo"), "depo adresi gönderilmez");
assert.equal(context.recentUsers.length, ADMIN_CONTEXT_LIMITS.users);
assert.deepEqual(Object.keys(context.recentUsers[0]).sort(),
  ["createdAt", "email", "emailVerified", "lastActiveAt", "name", "role", "services", "status"]);
assert.equal(context.recentUsers[0].name, "Ali Veli0");
assert.equal(context.failedDeployments.length, ADMIN_CONTEXT_LIMITS.failed);
assert.equal(context.failedDeployments[0].name, "shop-api");
assert.ok(context.failedDeployments.every((d) => (d.lastError ?? "").length <= 200));
assert.deepEqual(context.openTickets.map((t) => t.number), [7]);
assert.deepEqual(context.unpaidInvoices.map((i) => i.number), ["DV-1"], "ödenmiş ve sandbox faturalar dahil değil");
assert.equal(context.unpaidInvoices[0].total, 250);
assert.equal(context.revenueMonths.length, ADMIN_CONTEXT_LIMITS.months);
assert.deepEqual(context.countries.map((c) => c.country), ["Türkiye", "Germany"], "kullanıcı sayısına göre sıralı");
assert.deepEqual(Object.keys(context.countries[0]).sort(), ["activeServices", "country", "requests", "users", "verified"]);
assert.deepEqual(context.unavailable, []);

// Bir kaynak çökerse diğerleri yine gelir; hata ayrıntısı yanıta girmez.
const partial = await buildAdminContext({ ...source, listTickets: async () => { throw new Error("db down secret-x"); } }, NOW, { error() {} }, ADMIN_ID);
assert.deepEqual(partial.unavailable, ["openTickets"]);
assert.deepEqual(partial.openTickets, []);
assert.ok(!JSON.stringify(partial).includes("secret-x"));

// Uç: yalnız platform (yönetici) jetonu; kullanıcı jetonu 404 (varlık sızmaz).
async function call(scope, adminContext = source) {
  const app = express();
  app.use("/api/assistant/v1", makeAssistantApi({
    data: {}, platform: null, adminContext,
    requireAssistantToken: (req, _res, next) => { req.assistant = { scope, userId: ADMIN_ID, tokenId: "t", deploymentIds: new Set() }; next(); },
    preAuthLimiter: (_req, _res, next) => next(), tokenLimiter: (_req, _res, next) => next(), logger: { error() {} },
  }));
  const server = app.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/assistant/v1/admin/context`);
    return { status: response.status, body: await response.json() };
  } finally {
    server.close();
  }
}
const platform = await call("platform");
assert.equal(platform.status, 200);
assert.equal(platform.body.context.counts.users, 40);
assert.equal((await call("user")).status, 404);
assert.equal((await call("platform", null)).status, 404);

console.log("assistant-admin-context smoke: ok");
