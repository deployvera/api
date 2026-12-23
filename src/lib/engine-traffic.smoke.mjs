// Motor trafik ucu: kapı, doğrulama, biçimlendirme, üst-N kesimi, boş sonuç. Veritabanısız.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createEngineTrafficMiddlewares, parseDays, shapeTraffic } from "./engine-traffic.js";

const ok = (name) => console.log(`✓ ${name}`);
const TOKEN = "t".repeat(40);
const A = "a".repeat(24);
const B = "b".repeat(24);
const auth = { authorization: `Bearer ${TOKEN}` };

async function call({ token = TOKEN, headers = auth, body = { uuids: [A] }, rows = [], fail = false } = {}) {
  const queries = [];
  const chain = createEngineTrafficMiddlewares({
    query: async (u, d) => { queries.push([u, d]); if (fail) throw new Error("db"); return rows; },
    getToken: () => token, log: {},
  });
  const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  const req = { headers, body };
  for (const fn of chain) {
    let advanced = false;
    await fn(req, res, () => { advanced = true; });
    if (!advanced) break;
  }
  return { status: res.code, body: res.body, queries };
}

assert.equal((await call({ token: "" })).status, 404);
assert.equal((await call({ token: "kisa", headers: { authorization: "Bearer kisa" } })).status, 404);
for (const h of ["x-forwarded-for", "x-forwarded-host", "x-real-ip"]) assert.equal((await call({ headers: { ...auth, [h]: "1.1.1.1" } })).status, 404);
assert.equal((await call({ headers: { authorization: `Bearer ${"x".repeat(40)}` } })).status, 404);
assert.equal((await call({ headers: {} })).status, 404);
ok("kapı: kapalı / Traefik başlıkları / yanlış belirteç -> 404");

for (const body of [{}, { uuids: [] }, { uuids: ["ABC"] }, { uuids: [A], days: 2 }, { uuids: [A], days: "7" }, { uuids: [A], days: 0 }, { uuids: [A], days: 7.5 }, { uuids: [A], days: null },
  { uuids: Array.from({ length: 501 }, (_, i) => `a${String(i).padStart(20, "0")}`) }]) {
  const r = await call({ body }); assert.equal(r.status, 400); assert.equal(r.queries.length, 0);
}
ok("geçersiz gövde/days -> 400, sorgu yok");
assert.deepEqual([parseDays(undefined), parseDays(1), parseDays(7), parseDays(30), parseDays(3)], [1, 1, 7, 30, null]);
assert.deepEqual((await call({ body: { uuids: [A], days: 30 } })).queries, [[[A], 30]]);
assert.equal((await call()).queries[0][1], 1); ok("days varsayılanı 1, 1|7|30 geçer");

const countries = (n) => Array.from({ length: n }, (_, i) => ({ code: `C${i}`, requests: i + 1 }));
const rows = [
  { scope: "app", app_uuid: A, requests: "200", s2xx: "150", s3xx: "20", s4xx: "25", s5xx: "5", duration_ms: "10000", unique_ips: "12", last_at: "2026-12-21T10:00:00Z", countries: countries(8) },
  { scope: "app", app_uuid: B, requests: 0, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0, duration_ms: 0, unique_ips: 0, last_at: null, countries: [] },
  { scope: "total", app_uuid: null, requests: "200", unique_ips: "12", countries: countries(14) },
];
const r = await call({ body: { uuids: [A, B], days: 7 }, rows });
assert.equal(r.status, 200); assert.equal(r.body.days, 7);
assert.deepEqual(Object.keys(r.body.traffic), [A]);
const t = r.body.traffic[A];
assert.deepEqual([t.requests, t.s2xx, t.s3xx, t.s4xx, t.s5xx, t.avg_ms, t.unique_ips], [200, 150, 20, 25, 5, 50, 12]);
assert.equal(t.last_request_at, "2026-12-21T10:00:00.000Z");
assert.equal(t.countries.length, 8); assert.equal(t.countries[0].code, "C7");
assert.equal(r.body.totals.countries.length, 14); assert.equal(r.body.totals.requests, 200); assert.equal(r.body.totals.unique_ips, 12);
ok("biçim, avg_ms, ISO tarih, uuid trafiksizse yok, bütün ülkeler");
assert.equal(JSON.stringify(r.body).match(/\b\d+\.\d+\.\d+\.\d+\b/), null);

const empty = shapeTraffic([{ scope: "total", requests: 0, unique_ips: 0, countries: [] }], 1);
assert.deepEqual(empty, { days: 1, traffic: {}, totals: { requests: 0, unique_ips: 0, countries: [] } });
assert.deepEqual(shapeTraffic([], 1).totals, { requests: 0, unique_ips: 0, countries: [] });
assert.equal(shapeTraffic([{ scope: "app", app_uuid: A, requests: 3, duration_ms: 0, last_at: null, countries: [{ code: "??", requests: 3 }] }], 1).traffic[A].last_request_at, null);
ok("boş sonuç");
assert.equal((await call({ fail: true })).status, 500); ok("sorgu hatası -> 500");

const sqlText = readFileSync(new URL("../../db/266_engine_traffic_all_countries.sql", import.meta.url), "utf8");
assert.match(sqlText, /ADMIN_SERVER_ONLY/); assert.match(sqlText, /GRANT EXECUTE ON FUNCTION engine_traffic_summary\(text\[\], integer\) TO hosting_app/);
assert.doesNotMatch(sqlText.replace(/--.*$/gm, ""), /RETURN QUERY[\s\S]*\bg\.(city|isp|org|region)\b/);
ok("migration 266 şekli (sunucu bağlamı, yetki, IP/şehir/ISS dönmez)");
