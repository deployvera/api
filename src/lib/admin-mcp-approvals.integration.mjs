// Yönetici MCP onay yaşam döngüsü: gerçek Postgres (db/150), Coolify/destek eylemleri sahte.
// Çalıştırma: CI ortam değişkenleriyle, `npm run db:migrate` sonrası.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";
import { createRealData } from "../../scripts/ops/lib/admin-mcp-data.mjs";

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
const sqlApp = (await import("../config/db.js")).default;
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD, onnotice: () => {} });

const calls = [];
let failNext = false;
const actions = {
  redeploy: async (userId, id) => { calls.push(["redeploy", userId, id]); if (failNext) { failNext = false; throw new Error("boom"); } return { status: "QUEUED" }; },
  restart: async (userId, id) => { calls.push(["restart", userId, id]); return { status: "BUILDING" }; },
  cancelBuild: async (userId, id, buildId) => { calls.push(["cancelBuild", userId, id, buildId]); return { status: "STOPPED" }; },
  replyTicket: async (adminId, id, message) => { calls.push(["replyTicket", adminId, id, message]); return { status: "WAITING_CUSTOMER" }; },
  buildStatus: async (_app, buildId) => (buildId === "bld-running" ? "in_progress" : buildId === "bld-done" ? "finished" : null),
};
const data = createRealData({ sql: owner, actions, log: () => {} });
const refusal = (fn) => fn().then(() => assert.fail("refusal expected"), (error) => { assert.equal(error.name, "ToolRefusal", error.message); return error.code; });
const approve = async (id, adminId, decision = "approved") =>
  (await sqlApp`SELECT admin_mcp_approval_decide(${id}, ${adminId}, ${decision}) AS outcome`)[0].outcome;
const row = async (id) => (await owner`SELECT * FROM admin_mcp_approvals WHERE id = ${id}`)[0];

const created = { users: [] };
try {
  const mk = async (role) => {
    const [u] = await owner`INSERT INTO users (email, password, role, status, email_verified)
      VALUES (${`amcp-${crypto.randomUUID()}@example.test`}, 'x', ${role}, 'ACTIVE', true) RETURNING id`;
    created.users.push(u.id);
    return u.id;
  };
  const adminId = await mk("admin");
  const customer = await mk("user");
  const [plan] = await owner`SELECT id FROM plans LIMIT 1`;
  const [svc] = await owner`INSERT INTO services(user_id, plan_id, unit_price, status) VALUES (${customer}, ${plan.id}, 0, 'ACTIVE') RETURNING id`;
  const [dep] = await owner`INSERT INTO deployments(user_id, service_id, name, status, coolify_app_uuid)
    VALUES (${customer}, ${svc.id}, 'amcp-demo', 'LIVE', ${crypto.randomUUID()}) RETURNING id`;
  const [ticket] = await owner`INSERT INTO tickets(user_id, department, subject) VALUES (${customer}, 'TECHNICAL', 'secret subject') RETURNING id, number`;
  const [closed] = await owner`INSERT INTO tickets(user_id, department, subject, status) VALUES (${customer}, 'TECHNICAL', 'closed ticket subject', 'CLOSED') RETURNING id`;

  // 1) Oluşturma + yinelenen bekleyen onay yeniden kullanılır
  const a1 = await data.redeploy_deployment({ deployment_id: dep.id });
  assert.equal(a1.status, "approval_required");
  assert.match(a1.summary, /^Redeploy deployment amcp-demo$/);
  assert.ok(!/@|secret/.test(JSON.stringify(a1)));
  assert.equal((await data.redeploy_deployment({ deployment_id: dep.id })).approval_id, a1.approval_id);
  assert.equal((await row(a1.approval_id)).status, "pending");
  assert.equal(calls.length, 0);

  // 2) Onaysız / bekleyen: reddedilir
  assert.equal(await refusal(() => data.redeploy_deployment({ deployment_id: dep.id, approval_id: a1.approval_id })), "APPROVAL_PENDING");

  // 3) Uygulama rolü tabloya doğrudan erişemez; yalnız admin karar verebilir
  await assert.rejects(() => sqlApp`SELECT * FROM admin_mcp_approvals`, /permission denied/);
  await assert.rejects(() => sqlApp`UPDATE admin_mcp_approvals SET status = 'approved'`, /permission denied/);
  assert.equal(await approve(a1.approval_id, customer), "not_found");
  assert.equal((await sqlApp`SELECT * FROM admin_mcp_approval_get(${a1.approval_id}, ${customer})`).length, 0);
  const [seen] = await sqlApp`SELECT * FROM admin_mcp_approval_get(${a1.approval_id}, ${adminId})`;
  assert.equal(seen.status, "pending");
  assert.equal(seen.action, "redeploy_deployment");

  // 4) Onay -> iki eşzamanlı çalıştırma: yalnız biri yürür (FOR UPDATE, tek kullanım)
  assert.equal(await approve(a1.approval_id, adminId), "approved");
  assert.equal(await approve(a1.approval_id, adminId), "not_pending");
  const race = await Promise.allSettled([
    data.redeploy_deployment({ deployment_id: dep.id, approval_id: a1.approval_id }),
    data.redeploy_deployment({ deployment_id: dep.id, approval_id: a1.approval_id }),
  ]);
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(race.find((r) => r.status === "rejected").reason.code, "APPROVAL_USED");
  assert.deepEqual(calls, [["redeploy", customer, dep.id]]);
  const used = await row(a1.approval_id);
  assert.equal(used.status, "used");
  assert.ok(used.used_at && used.decided_at);
  assert.equal(used.decided_by, adminId);
  const [audit] = await owner`SELECT * FROM admin_audit WHERE action = 'DEPLOYMENT_DEPLOY' AND target_id = ${dep.id}`;
  assert.equal(audit.admin_id, adminId);
  assert.equal(audit.detail.source, "admin-mcp");
  assert.equal(audit.detail.result, "success");
  assert.equal(audit.detail.approval_id, a1.approval_id);

  // 5) Reddedilen onay
  const a2 = await data.restart_deployment({ deployment_id: dep.id });
  assert.equal(await approve(a2.approval_id, adminId, "denied"), "denied");
  assert.equal(await refusal(() => data.restart_deployment({ deployment_id: dep.id, approval_id: a2.approval_id })), "APPROVAL_DENIED");

  // 6) Süresi dolan onay (onaylanmış olsa bile) ve süresi dolmuş bekleyen karar
  const a3 = await data.restart_deployment({ deployment_id: dep.id });
  assert.equal(await approve(a3.approval_id, adminId), "approved");
  await owner`UPDATE admin_mcp_approvals SET expires_at = now() - interval '1 second' WHERE id = ${a3.approval_id}`;
  assert.equal(await refusal(() => data.restart_deployment({ deployment_id: dep.id, approval_id: a3.approval_id })), "APPROVAL_EXPIRED");
  assert.equal((await row(a3.approval_id)).status, "expired");
  const a4 = await data.restart_deployment({ deployment_id: dep.id });
  await owner`UPDATE admin_mcp_approvals SET expires_at = now() - interval '1 second' WHERE id = ${a4.approval_id}`;
  assert.equal((await sqlApp`SELECT * FROM admin_mcp_approval_get(${a4.approval_id}, ${adminId})`)[0].status, "expired");
  assert.equal(await approve(a4.approval_id, adminId), "expired");
  assert.equal((await data.check_admin_approval({ approval_id: a4.approval_id })).status, "expired");
  assert.equal(calls.length, 1);

  // 7) reply_ticket: değişen mesaj reddedilir, doğru mesaj yürür, metin yansımaz
  const message = "Merhaba, sorun giderildi.";
  const t1 = await data.reply_ticket({ ticket_id: ticket.id, message });
  assert.match(t1.summary, new RegExp(`ticket #${ticket.number}$`));
  assert.ok(!t1.summary.includes("Merhaba") && !JSON.stringify(t1).includes("secret subject"));
  const [shown] = await sqlApp`SELECT * FROM admin_mcp_approval_get(${t1.approval_id}, ${adminId})`;
  assert.equal(shown.payload.message, message, "approval page must be able to show the full message");
  assert.equal(await approve(t1.approval_id, adminId), "approved");
  assert.equal(await refusal(() => data.reply_ticket({ ticket_id: ticket.id, message: `${message} Ek.`, approval_id: t1.approval_id })), "APPROVAL_MISMATCH");
  assert.equal((await row(t1.approval_id)).status, "approved");
  const sent = await data.reply_ticket({ ticket_id: ticket.id, message, approval_id: t1.approval_id });
  assert.equal(sent.status, "executed");
  assert.ok(!JSON.stringify(sent).includes("Merhaba"));
  assert.deepEqual(calls.at(-1), ["replyTicket", adminId, ticket.id, message]);
  const [replyAudit] = await owner`SELECT * FROM admin_audit WHERE action = 'TICKET_REPLY' AND target_id = ${ticket.id}`;
  assert.equal(replyAudit.detail.message_length, message.length);
  assert.ok(!JSON.stringify(replyAudit.detail).includes("Merhaba"));
  assert.equal(await refusal(() => data.reply_ticket({ ticket_id: closed.id, message })), "ACTION_NOT_POSSIBLE");
  assert.equal(await refusal(() => data.reply_ticket({ ticket_id: crypto.randomUUID(), message })), "TARGET_NOT_FOUND");

  // 8) cancel_build: yalnız süren derleme
  assert.equal(await refusal(() => data.cancel_build({ deployment_id: dep.id, build_id: "bld-done" })), "ACTION_NOT_POSSIBLE");
  assert.equal(await refusal(() => data.cancel_build({ deployment_id: dep.id, build_id: "bld-missing" })), "TARGET_NOT_FOUND");
  const c1 = await data.cancel_build({ deployment_id: dep.id, build_id: "bld-running" });
  assert.equal(await approve(c1.approval_id, adminId), "approved");
  assert.equal((await data.cancel_build({ deployment_id: dep.id, build_id: "bld-running", approval_id: c1.approval_id })).status, "executed");
  assert.deepEqual(calls.at(-1), ["cancelBuild", customer, dep.id, "bld-running"]);

  // 9) Eylem hatası: onay yanar, başarısızlık denetime yazılır
  const f1 = await data.redeploy_deployment({ deployment_id: dep.id });
  await approve(f1.approval_id, adminId);
  failNext = true;
  assert.equal(await refusal(() => data.redeploy_deployment({ deployment_id: dep.id, approval_id: f1.approval_id })), "ACTION_FAILED");
  assert.equal((await row(f1.approval_id)).status, "used");
  const failed = await owner`SELECT detail FROM admin_audit WHERE action = 'DEPLOYMENT_DEPLOY' AND detail->>'result' = 'failed'`;
  assert.equal(failed.length, 1);

  // 10) Olmayan hedef ve bekleyen sınırı
  assert.equal(await refusal(() => data.redeploy_deployment({ deployment_id: crypto.randomUUID() })), "TARGET_NOT_FOUND");
  await owner`UPDATE admin_mcp_approvals SET status = 'denied' WHERE status = 'pending'`;
  for (let i = 0; i < 20; i++) await data.reply_ticket({ ticket_id: ticket.id, message: `m${i}` });
  assert.equal(await refusal(() => data.reply_ticket({ ticket_id: ticket.id, message: "one too many" })), "TOO_MANY_PENDING");

  console.log("✓ admin MCP approvals: lifecycle, race, expiry, mismatch, RLS, audit");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await owner`DELETE FROM admin_mcp_approvals`;
  await owner`DELETE FROM admin_audit WHERE admin_id = ANY(${created.users})`;
  await owner`DELETE FROM users WHERE id = ANY(${created.users})`;
  await sqlApp.end({ timeout: 2 });
  await owner.end({ timeout: 2 });
  process.exit(process.exitCode ?? 0);
}
