import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") {
  throw new Error("Journey access tests require a local test database");
}
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
  database: process.env.DB_NAME, user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
const rollback = new Error("rollback journey fixtures");
try {
  try {
    await owner.begin(async tx => {
      const adminId = crypto.randomUUID(), userId = crypto.randomUUID(), sessionId = crypto.randomUUID();
      for (const [id, role] of [[adminId, "admin"], [userId, "user"]]) {
        await tx`INSERT INTO users (id, email, password, role, status)
          VALUES (${id}, ${`journey-${id}@example.invalid`}, 'test-only', ${role}, 'ACTIVE')`;
      }
      await tx`SET LOCAL ROLE hosting_app`;
      const denied = error => error.code === "42501";
      await assert.rejects(tx.savepoint(sp => sp`SELECT * FROM product_journey_events`), denied);
      const eventId = crypto.randomUUID();
      await tx`SELECT journey_record_event(${eventId}, ${sessionId}, NULL, 'landing', 'entered', NULL, 'browser')`;
      await tx`SELECT journey_record_event(${eventId}, ${sessionId}, NULL, 'landing', 'entered', NULL, 'browser')`;
      await tx`SELECT journey_record_event(${crypto.randomUUID()}, ${sessionId}, ${userId}, 'pricing', 'left', 1250, 'browser')`;
      // NOW() is constant inside this rollback transaction; emulate separate HTTP events.
      await tx`RESET ROLE`;
      await tx`UPDATE product_journey_events SET occurred_at=NOW()+INTERVAL '1 millisecond' WHERE session_id=${sessionId} AND step='pricing'`;
      await tx`SET LOCAL ROLE hosting_app`;
      await assert.rejects(tx.savepoint(sp => sp`SELECT journey_admin_report(${userId}, NOW()-INTERVAL '30 days')`), denied);
      const [{ report }] = await tx`SELECT journey_admin_report(${adminId}, NOW()-INTERVAL '30 days') AS report`;
      assert.ok(report.counts.some(row => row.step === 'landing' && row.entered >= 1));
      assert.ok(report.durations.some(row => row.step === 'pricing' && row.median_duration_ms > 0));
      assert.ok(report.stuck.some(row => row.user_id === userId && row.step === 'pricing'));
      await tx`RESET ROLE`;
      assert.equal((await tx`SELECT COUNT(*)::int AS n FROM product_journey_events WHERE session_id=${sessionId} AND user_id=${userId}`)[0].n, 2);
      await tx`UPDATE users SET status='SUSPENDED' WHERE id=${adminId}`;
      await tx`UPDATE product_journey_events SET occurred_at=NOW()-INTERVAL '181 days' WHERE session_id=${sessionId}`;
      await tx`SET LOCAL ROLE hosting_app`;
      await assert.rejects(tx.savepoint(sp => sp`SELECT journey_admin_report(${adminId}, NOW()-INTERVAL '30 days')`), denied);
      await tx`SELECT journey_prune_events()`;
      await tx`RESET ROLE`;
      assert.equal((await tx`SELECT COUNT(*)::int AS n FROM product_journey_events WHERE session_id=${sessionId}`)[0].n, 0);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
  console.log("✓ journey access: private rows, event write/link/dedupe, admin-only report and retention passed");
} finally { await owner.end(); }
