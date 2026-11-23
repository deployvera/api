// 185 gerilemesi: auth_find_by_email, requestReset'in dayandığı email_verified alanını döndürmeli.
import assert from "node:assert/strict";
import postgres from "postgres";

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD, onnotice: () => {} });
const email = `reset-lookup-${Date.now()}@example.test`;
try {
  await owner`INSERT INTO users (email, password, name, surname, role, status, email_verified)
              VALUES (${email}, 'x', 'Reset', 'Lookup', 'user', 'ACTIVE', true)`;
  const [row] = await owner`SELECT * FROM auth_find_by_email(${email.toUpperCase()})`;
  assert.ok(row, "kullanıcı bulunmalı");
  assert.equal(row.email_verified, true, "email_verified dönmeli (yoksa şifre sıfırlama sessizce durur)");
  assert.equal(row.status, "ACTIVE");
  console.log("✓ auth_find_by_email returns email_verified");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await owner`DELETE FROM users WHERE email = ${email}`;
  await owner.end({ timeout: 2 });
}
