import assert from "node:assert/strict";
import { invoiceDetailHandler, invoiceListHandler, isUuid } from "./invoice-routes.js";

const mkRes = () => {
  const res = { statusCode: 200, body: undefined };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
};
const silent = { error() {} };
const OWN = "6f1c1a52-3b0e-4e0f-9a52-8f7f1c2d3e4a";
const OTHERS = "0b9d3c1e-7a44-4c2b-8d11-2f6e5a9b7c10";

// isUuid
for (const ok of [OWN, OWN.toUpperCase()]) assert.equal(isUuid(ok), true);
for (const bad of ["not-a-uuid", "", "1", `${OWN}x`, `'; DROP TABLE invoices;--`, "../../etc/passwd", undefined, null, 5]) {
  assert.equal(isUuid(bad), false, String(bad));
}

// Geçersiz id: veritabanına hiç gidilmez, 404 INVOICE_NOT_FOUND
let calls = 0;
const detail = invoiceDetailHandler({
  findInvoice: async (_user, id) => {
    calls += 1;
    if (id === OWN) return { id, number: "INV-1" };
    if (id === OTHERS) return undefined; // RLS: başkasının faturası görünmez
    const err = new Error('invalid input syntax for type uuid: "secret-detail"'); err.code = "22P02"; throw err;
  },
  resourceUserId: () => "user-1",
  logger: silent,
});
{
  const res = mkRes();
  await detail({ params: { id: "not-a-uuid" }, user: { id: "user-1" } }, res);
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.body, { status: "Invoice not found", code: "INVOICE_NOT_FOUND" });
  assert.equal(calls, 0, "geçersiz id sorguya ulaşmamalı");
}
// Başkasının geçerli faturası: aynı 404 (IDOR korunur)
{
  const res = mkRes();
  await detail({ params: { id: OTHERS }, user: { id: "user-1" } }, res);
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.code, "INVOICE_NOT_FOUND");
}
// Kendi faturası: 200
{
  const res = mkRes();
  await detail({ params: { id: OWN }, user: { id: "user-1" } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.invoice.id, OWN);
}
// Beklenmeyen hata: 500, iç hata metni istemciye yazılmaz
{
  const broken = invoiceDetailHandler({
    findInvoice: async () => { throw new Error('connection to "db-internal-host:5432" refused'); },
    resourceUserId: () => "user-1",
    logger: silent,
  });
  const res = mkRes();
  await broken({ params: { id: OWN }, user: { id: "user-1" } }, res);
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.code, "INVOICE_LOAD_FAILED");
  assert.equal("error" in res.body, false);
  assert.doesNotMatch(JSON.stringify(res.body), /db-internal-host|refused|secret-detail/);
}
// Liste: hata metni sızmaz
{
  const list = invoiceListHandler({ listInvoices: async () => { throw new Error("relation \"invoices\" internal"); }, logger: silent });
  const res = mkRes();
  await list({ user: { id: "user-1" } }, res);
  assert.equal(res.statusCode, 500);
  assert.equal("error" in res.body, false);
  assert.doesNotMatch(JSON.stringify(res.body), /relation|internal/);
  const ok = invoiceListHandler({ listInvoices: async () => [{ id: OWN }], logger: silent });
  const res2 = mkRes();
  await ok({ user: { id: "user-1" } }, res2);
  assert.deepEqual(res2.body, { status: "ok", invoices: [{ id: OWN }] });
}
console.log("invoice-routes smoke passed");
