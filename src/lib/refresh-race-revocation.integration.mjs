import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

// Denetim auth/refresh-race-grace-ignores-family-revocation: çıkış / şifre sıfırlama sonrası,
// 30 sn'lik yarış payı içindeki ESKİ jeton erişim jetonu üretmemeli; meşru sekme yarışı korunmalı.
if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
const { startSession, rotateSession, endSession, revokeAllSessions, REFRESH_OUTCOME } = await import("./refresh-tokens.js");
const sqlApp = (await import("../config/db.js")).default;
const redis = (await import("../config/redis.js")).default;
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
const ids = [];
const ctx = { userAgent: "test", ip: "127.0.0.1" };
try {
  const mk = async () => {
    const [u] = await owner`INSERT INTO users (email, password, role, status, email_verified)
      VALUES (${`race-${crypto.randomUUID()}@example.test`}, 'x', 'user', 'ACTIVE', true) RETURNING id`;
    ids.push(u.id);
    return u.id;
  };
  const rotated = async (userId) => {
    const first = await startSession(userId, { remembered: true, ...ctx });
    const next = await rotateSession(first.token, ctx);
    assert.equal(next.outcome, REFRESH_OUTCOME.ROTATED);
    return { old: first.token, next: next.token };
  };

  // Meşru yarış: aile hâlâ canlıyken eski jeton RACE döner.
  const a = await rotated(await mk());
  assert.equal((await rotateSession(a.old, ctx)).outcome, REFRESH_OUTCOME.RACE);

  // Çıkış: ardıl jeton LOGOUT ile iptal edilir; eski jeton 30 sn içinde bile INVALID olmalı.
  const b = await rotated(await mk());
  await endSession(b.next);
  assert.equal((await rotateSession(b.old, ctx)).outcome, REFRESH_OUTCOME.INVALID);

  // Şifre sıfırlama / tüm oturumlar: revoke_user sonrası eski jeton INVALID olmalı.
  const userId = await mk();
  const c = await rotated(userId);
  assert.ok((await revokeAllSessions(userId)) >= 1);
  assert.equal((await rotateSession(c.old, ctx)).outcome, REFRESH_OUTCOME.INVALID);
  console.log("PASS rotated refresh token inside the race grace is rejected after logout/revoke-all; real tab race still allowed");
} finally {
  if (ids.length) await owner`DELETE FROM users WHERE id = ANY(${ids})`;
  await owner.end();
  await sqlApp.end();
  await redis.quit?.().catch?.(() => {});
}
