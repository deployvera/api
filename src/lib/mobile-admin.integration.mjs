import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import postgres from "postgres";
if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
const sql = (await import("../config/db.js")).default;
const mobile = await import("./admin-mobile.js");
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
const base = "http://127.0.0.1:15839/api";
const server = spawn(process.execPath, ["src/index.js"], { env: { ...process.env, PORT: "15839", BILLING_CRON_ENABLED: "false", ADMIN_PUSH_ENABLED: "false" }, stdio: ["ignore", "pipe", "pipe"] });
let logs = ""; server.stdout.on("data", (v) => { logs = (logs + v).slice(-3000); }); server.stderr.on("data", (v) => { logs = (logs + v).slice(-3000); });
let ids = [];
  const response = await fetch(base + path, { method, headers: { Authorization: `${read ? "MobileRead" : "Mobile"} ${token}`,
  return { status: response.status, body: await response.json() };
}
try {
  let ready = false;
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + "/health")).ok) { ready = true; break; } } catch {} await new Promise((r) => setTimeout(r, 150)); }
  assert.ok(ready, logs);
  for (const role of ["admin", "user"]) { const [row] = await owner`INSERT INTO users (email, password, role, status)
    VALUES (${`mobile-http-${crypto.randomUUID()}@example.test`}, 'test-only', ${role}, 'ACTIVE') RETURNING id`; ids.push(row.id); }
  const dashboard = await request("/mobile/admin/dashboard", enrolled.dashboardToken, "GET", undefined, undefined, true);
  assert.equal(dashboard.status, 200); assert.ok("users" in dashboard.body.counts); assert.equal("revenue_total" in dashboard.body.counts, false);
  assert.equal((await request("/admin/users", enrolled.dashboardToken, "GET", undefined, undefined, true)).status, 404);
  assert.equal((await request("/mobile/admin/push", enrolled.dashboardToken, "GET", undefined, undefined, true)).status, 200);
  assert.equal((await request("/mobile/admin/push", enrolled.dashboardToken, "PUT", { token: "ExpoPushToken[test_token_123456]" }, undefined, true)).status, 401);
  assert.equal((await request("/mobile/admin/push", enrolled.token, "PUT", { token: "ExpoPushToken[test_token_123456]" })).status, 401);
  assert.equal((await request("/mobile/admin/push", enrolled.token, "PUT", { token: "ExpoPushToken[test_token_123456]" }, pushGrant.body.token)).status, 200);
  }
  const target = `/admin/users/${ids[1]}/status`;
  assert.equal((await request(target, enrolled.token, "POST", { status: "ACTIVE" })).status, 401);
  assert.equal((await request(`/admin/users/${ids[0]}/status`, enrolled.token, "POST", { status: "ACTIVE" }, grant.body.token)).status, 401);
  const action = await request(target, enrolled.token, "POST", { status: "ACTIVE" }, grant.body.token); assert.equal(action.status, 200, JSON.stringify(action.body));
  assert.equal((await request(target, enrolled.token, "POST", { status: "ACTIVE" }, grant.body.token)).status, 401);
  assert.equal((await request("/admin/users", enrolled.token)).status, 401);
  assert.equal((await request("/mobile/admin/dashboard", enrolled.dashboardToken, "GET", undefined, undefined, true)).status, 401);
  console.log("✓ mobile HTTP: overview privacy, all admin lists, customer workspace, bound/replay-safe actions and revocation");
} finally {
  server.kill("SIGTERM");
  for (const id of ids) { await owner`DELETE FROM admin_audit WHERE admin_id = ${id}`; await owner`DELETE FROM users WHERE id = ${id}`; }
}
