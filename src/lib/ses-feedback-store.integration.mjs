// Never reads DB_HOST / DATABASE_URL as a connection target. Choose exactly one:
// - PGlite: SES_TEST_PGLITE_MODULE=/absolute/path/to/pglite/dist/index.js
// - PostgreSQL: SES_TEST_DATABASE_URL=postgres://owner:password@127.0.0.1:5432/ses_feedback_ci
//   and SES_TEST_ALLOW_DISPOSABLE_DB=true, NODE_ENV=test.
// PostgreSQL mode requires a dedicated ses_feedback_ci or ses_feedback_test*
// database and creates/drops only its own random schema. hosting_app must exist.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { recipientHash } from "./ses-feedback.js";

const testUrl = process.env.SES_TEST_DATABASE_URL;
const pgliteModule = process.env.SES_TEST_PGLITE_MODULE;
if (Boolean(testUrl) === Boolean(pgliteModule)) {
  throw new Error("Choose exactly one explicit SES_TEST_DATABASE_URL or SES_TEST_PGLITE_MODULE; default application DB is never used");
}
let database;
let storeDatabase;
let closeDatabase;
let prepareDatabase;
if (testUrl) {
  let url;
  try { url = new URL(testUrl); } catch { throw new Error("SES test DB URL is invalid"); }
  const databaseName = decodeURIComponent(url.pathname.slice(1));
  if (process.env.NODE_ENV !== "test" || process.env.SES_TEST_ALLOW_DISPOSABLE_DB !== "true" ||
      !["postgres:", "postgresql:"].includes(url.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      !/^ses_feedback_(?:ci|test)(?:_[a-z0-9_]+)?$/.test(databaseName) || url.search || url.hash) {
    throw new Error("SES DB test requires NODE_ENV=test, explicit disposable opt-in, loopback host and a dedicated ses_feedback_ci/test database");
  }
  const client = postgres(testUrl, { max: 1, ssl: false, connect_timeout: 5, onnotice() {} });
  const schema = `ses_feedback_test_${randomUUID().replaceAll("-", "")}`;
  let createdSchema = false;
  database = {
    exec: (statement) => client.unsafe(statement),
    query: async (statement, values = []) => ({ rows: await client.unsafe(statement, values) }),
  };
  storeDatabase = client;
  prepareDatabase = async () => {
    const roles = await client`SELECT 1 FROM pg_roles WHERE rolname = 'hosting_app'`;
    if (roles.length !== 1) throw new Error("hosting_app must be created by the normal CI migrations first");
    await client`CREATE SCHEMA ${client(schema)}`;
    createdSchema = true;
    await client`GRANT USAGE ON SCHEMA ${client(schema)} TO hosting_app`;
    await client`SELECT set_config('search_path', ${`${schema},pg_catalog`}, false)`;
  };
  closeDatabase = async () => {
    try {
      if (createdSchema) {
        await client`RESET ROLE`;
        await client`SELECT set_config('search_path', 'pg_catalog', false)`;
        await client`DROP SCHEMA ${client(schema)} CASCADE`;
      }
    } finally { await client.end({ timeout: 5 }); }
  };
} else {
  const { PGlite } = await import(pgliteModule);
  database = new PGlite();
  storeDatabase = sqlAdapter(database);
  prepareDatabase = () => database.exec("CREATE ROLE hosting_app;");
  closeDatabase = () => database.close();
}

// Loaded only after explicit target validation. The factory always receives our
// disposable connection; its application default is never queried by this test.
const { createEmailFeedbackStore } = await import("./email-feedback-store.js");

function sqlAdapter(connection) {
  const tag = async (strings, ...values) => {
    const statement = strings.reduce((sql, part, index) => sql + part + (index < values.length ? `$${index + 1}` : ""), "");
    return (await connection.query(statement, values)).rows;
  };
  tag.begin = (fn) => connection.transaction((tx) => fn(sqlAdapter(tx)));
  return tag;
}
try {
  await prepareDatabase();
  await database.exec(await readFile(new URL("../../db/139_ses_email_feedback.sql", import.meta.url), "utf8"));
  await database.exec("SET ROLE hosting_app;");
  const store = createEmailFeedbackStore(storeDatabase);
  const hash = recipientHash("recipient@example.com");
  const event = { eventType: "Bounce", sesMessageId: "ses-1", snsMessageId: "sns-1", feedbackId: "bounce-feedback-1",
    happenedAt: "2026-09-23T12:00:00Z", bounceType: "Permanent", subtype: "General",
    suppression: "HARD_BOUNCE", recipients: [{ hash, status: "5.1.1" }] };
  assert.equal(await store.isSuppressed(hash), false);
  assert.equal(await store.record(event), 1);
  assert.equal(await store.isSuppressed(hash), true);
  assert.equal(await store.record({ ...event, snsMessageId: "different-sns-envelope" }), 0);
  const count = await database.query("SELECT count(*) AS n FROM email_delivery_events");
  assert.equal(Number(count.rows[0].n), 1);

  // Later delivery never unsuppresses; later bounce cannot erase a complaint.
  await store.record({ ...event, eventType: "Complaint", sesMessageId: "ses-2", suppression: "COMPLAINT", bounceType: null, subtype: "abuse" });
  await store.record({ ...event, sesMessageId: "ses-3", happenedAt: "2026-09-23T11:00:00Z" });
  await store.record({ ...event, eventType: "Delivery", feedbackId: "", suppression: null, bounceType: null, subtype: null, happenedAt: "2026-09-23T13:00:00Z" });
  const suppression = await database.query("SELECT reason, last_event_at FROM email_suppressions WHERE recipient_hash = $1", [hash]);
  assert.equal(suppression.rows[0].reason, "COMPLAINT");
  assert.equal(suppression.rows[0].last_event_at.toISOString(), "2026-09-23T12:00:00.000Z");
  assert.equal(await store.isSuppressed(hash), true);

  const notSpamHash = recipientHash("not-spam@example.com");
  const positiveFeedback = { ...event, eventType: "Complaint", sesMessageId: "ses-notspam", feedbackId: "positive-feedback",
    suppression: null, bounceType: null, subtype: "not-spam", recipients: [{ hash: notSpamHash, status: null }] };
  await store.record(positiveFeedback);
  assert.equal(await store.isSuppressed(notSpamHash), false);
  // Distinct feedback for the same SES message is not a duplicate wrapper.
  await store.record({ ...positiveFeedback, feedbackId: "abuse-feedback", suppression: "COMPLAINT", subtype: "abuse" });
  assert.equal(await store.isSuppressed(notSpamHash), true);
  await store.record({ ...positiveFeedback, feedbackId: "later-positive-feedback" });
  assert.equal(await store.isSuppressed(notSpamHash), true);

  const softHash = recipientHash("soft-bounce@example.com");
  await store.record({ ...event, sesMessageId: "ses-soft", bounceType: "Transient", suppression: null, recipients: [{ hash: softHash, status: "4.2.2" }] });
  assert.equal(await store.isSuppressed(softHash), false);

  // A later recipient failing its constraint must roll back the whole event.
  const rollbackHash = recipientHash("rollback@example.com");
  await assert.rejects(store.record({ ...event, sesMessageId: "ses-rollback", recipients: [{ hash: rollbackHash, status: "5.1.1" }, { hash: "invalid-hash", status: null }] }));
  assert.equal(await store.isSuppressed(rollbackHash), false);
  assert.equal(Number((await database.query("SELECT count(*) AS n FROM email_delivery_events WHERE ses_message_id = 'ses-rollback'")).rows[0].n), 0);

  // Restoring a suppressed address remains an owner operation, not app access.
  await assert.rejects(database.query("DELETE FROM email_suppressions WHERE recipient_hash = $1", [hash]), /permission denied/);
  await assert.rejects(database.query("DELETE FROM email_delivery_events"), /permission denied/);
  console.log("SES feedback PostgreSQL integration: migration, app grants, idempotency, suppression precedence and transaction rollback ok");
} finally {
  await closeDatabase();
}
