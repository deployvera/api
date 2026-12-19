// Ödemesi bekleyen ilk siparişi olan kullanıcı ikinci sipariş açamaz; ödenince/iptalinde açabilir.
// Yalnız tek kullanımlık yerel veritabanında çalışır (billing-currency.integration.mjs ile aynı kural).
import assert from "node:assert/strict";
import postgres from "postgres";
import crypto from "node:crypto";
import { createService } from "./services.js";
import { validateLegalAcceptance } from "./legal.js";
import legalPolicies from "./legal-policies.json" with { type: "json" };

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw Error("Disposable local database required");
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: "tiramisu", password: process.env.DB_OWNER_PASSWORD, database: process.env.DB_NAME });
let id;
try {
  const [user] = await owner`INSERT INTO users(email,password,country,status,email_verified) VALUES (${"open-order-" + crypto.randomUUID() + "@example.test"},'fixture','TR','ACTIVE',true) RETURNING id`;
  id = user.id;
  const acceptance = () => validateLegalAcceptance({ version: legalPolicies.version, accepted: true }, "SERVICE_PAID");
  const first = await createService(id, { planId: "container-basic", legalAcceptance: acceptance() });
  const [invoice] = await owner`SELECT * FROM invoice_create_for_service(${first.id},'fixture',${Number(first.unit_price)},20,7,NOW(),NOW()+interval '1 month')`;

  // Faturası ödenmemiş ilk sipariş varken ikincisi reddedilir ve mevcut fatura bildirilir.
  await assert.rejects(createService(id, { planId: "container-basic", legalAcceptance: acceptance() }), (error) => {
    assert.equal(error.code, "OPEN_ORDER_EXISTS");
    assert.equal(error.details.invoiceId, invoice.id);
    assert.equal(error.details.serviceId, first.id);
    return true;
  });
  assert.equal((await owner`SELECT count(*)::int AS n FROM services WHERE user_id=${id}`)[0].n, 1, "ikinci hizmet açılmadı");

  // Eşzamanlı iki istek: yalnız biri geçer.
  await owner`UPDATE services SET status='CANCELLED' WHERE id=${first.id}`;
  const settled = await Promise.allSettled([1, 2].map(() => createService(id, { planId: "container-basic", legalAcceptance: acceptance() })));
  assert.equal(settled.filter((r) => r.status === "fulfilled").length, 1, "eşzamanlı isteklerden yalnız biri hizmet açar");
  console.log("PASS: open unpaid order blocks a new order (409 details), cancelled order unblocks, concurrent requests create one service");
} finally {
  if (id) { await owner`DELETE FROM invoices WHERE user_id=${id}`; await owner`DELETE FROM users WHERE id=${id}`; }
  await owner.end();
  const { default: sql } = await import("../config/db.js");
  await sql.end();
}
