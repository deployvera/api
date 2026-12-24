import assert from "node:assert/strict";
import postgres from "postgres";
import sql from "../config/db.js";
import { listPlans } from "./services.js";

const owner = postgres({
  host: process.env.DB_HOST || "127.0.0.1",
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME || "hosting",
  username: process.env.DB_OWNER || "tiramisu",
  password: process.env.POSTGRES_PASSWORD || "ci_owner_password",
});

const marker = `founder-smoke-${Date.now()}`;

try {
  const users = await owner`
    INSERT INTO users (email, password, status, email_verified)
    SELECT ${marker} || '-' || n || '@example.invalid', 'not-a-real-hash', 'ACTIVE', true
    FROM generate_series(1, 12) AS n
    RETURNING id
  `;

  const results = await Promise.all(
    users.map(async ({ id }) => {
      const [{ claim_founder_discount: percent }] =
        await owner`SELECT claim_founder_discount(${id})`;
      return Number(percent);
    }),
  );

  // 198: yeni kurucu hakkı verilmez; indirim kapalıdır.
  assert.equal(results.filter((value) => value === 0).length, 12, "yeni kurucu hakkı verilmemeli");
  const [status] = await owner`SELECT * FROM founder_offer_status()`;
  assert.equal(Number(status.remaining), 0);
  assert.equal(Number(status.discount_percent), 0);

  // Mevcut hak sahibinin indirimi korunur.
  await owner`UPDATE users SET founder_discount_percent = 50 WHERE id = ${users[0].id}`;
  const [{ claim_founder_discount: kept }] =
    await owner`SELECT claim_founder_discount(${users[0].id})`;
  assert.equal(Number(kept), 50, "mevcut hak sahibinin indirimi kalıcı olmalı");

  const publicVps = await listPlans({ category: "vps", includeUnavailable: true });
  assert.equal(publicVps.length, 3, "kategori vitrini pasif VPS paketlerini de göstermeli");
  assert.ok(publicVps.every((plan) => plan.active === false));

  const purchasableVps = await listPlans({ category: "vps" });
  assert.equal(purchasableVps.length, 0, "pasif paketler satın alma kataloğuna girmemeli");

  console.log("✓ kurucu indirimi kapalı, mevcut hak korunur ve public/purchasable katalog sınırı doğrulandı");
} finally {
  await owner`DELETE FROM users WHERE email LIKE ${`${marker}-%`}`;
  await Promise.all([owner.end(), sql.end()]);
}
