import assert from "node:assert/strict";
import { createCloudflareDns } from "./cloudflare-dns.js";
import { DnsProviderError } from "./dns-providers.js";

const TOKEN = "cf_SECRET_token_0123456789abcdef";
const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

function fakeCloudflare({ tokenStatus = 200, zones = { "ajans.com": "z1" }, records = [], zoneStatus = 200 } = {}) {
  const state = { calls: [], records: records.map((r, i) => ({ id: `r${i}`, ...r })), seq: 100 };
  state.fetch = async (url, init = {}) => {
    const u = new URL(url);
    state.calls.push({ method: init.method, path: u.pathname + u.search, body: init.body ? JSON.parse(init.body) : null, auth: init.headers.authorization });
    const path = u.pathname.replace("/client/v4", "");
    if (path === "/user/tokens/verify") {
      return tokenStatus === 200 ? json(200, { success: true, result: { status: "active" } }) : json(tokenStatus, { success: false, errors: [{ message: `bad ${TOKEN}` }] });
    }
    if (path === "/zones") {
      if (zoneStatus !== 200) return json(zoneStatus, { success: false });
      const name = u.searchParams.get("name");
      return json(200, { success: true, result: zones[name] ? [{ id: zones[name], name }] : [] });
    }
    const m = path.match(/^\/zones\/([^/]+)\/dns_records(?:\/(.+))?$/);
    if (m && init.method === "GET") return json(200, { success: true, result: state.records.filter((r) => r.name === u.searchParams.get("name")) });
    if (m && init.method === "POST") { state.records.push({ id: `n${state.seq++}`, name: JSON.parse(init.body).name, type: JSON.parse(init.body).type, content: JSON.parse(init.body).content }); return json(200, { success: true, result: {} }); }
    if (m && init.method === "DELETE") { state.records = state.records.filter((r) => r.id !== m[2]); return json(200, { success: true, result: {} }); }
    throw new Error(`unexpected ${init.method} ${path}`);
  };
  return state;
}
const wanted = [
  { type: "TXT", name: "_deployvera.ajans.com", value: "deployvera-verification=abc", purpose: "OWNERSHIP" },
  { type: "A", name: "ajans.com", value: "203.0.113.10", purpose: "ROUTING" },
  { type: "CNAME", name: "www.ajans.com", value: "app.deployvera.app", purpose: "ROUTING" },
];
const run = (state, extra = {}) => createCloudflareDns(TOKEN, { fetch: state.fetch }).apply({ zoneCandidates: ["ajans.com"], records: wanted, ...extra });
const noToken = (error) => { assert.ok(!String(error.message).includes(TOKEN)); assert.ok(!JSON.stringify(error).includes(TOKEN)); return true; };

// Biçimsiz token: ağa hiç çıkmadan reddedilir
assert.throws(() => createCloudflareDns("short"), (e) => e.code === "CLOUDFLARE_TOKEN_INVALID");

// Geçersiz token
let st = fakeCloudflare({ tokenStatus: 401 });
await assert.rejects(run(st), (e) => e instanceof DnsProviderError && e.code === "CLOUDFLARE_TOKEN_INVALID" && noToken(e));

// Bölge yok
st = fakeCloudflare({ zones: {} });
await assert.rejects(run(st), (e) => e.code === "CLOUDFLARE_ZONE_NOT_FOUND" && noToken(e));

// İzin yok
st = fakeCloudflare({ zoneStatus: 403 });
await assert.rejects(run(st), (e) => e.code === "CLOUDFLARE_PERMISSION_DENIED" && noToken(e));

// Ağ hatası
await assert.rejects(createCloudflareDns(TOKEN, { fetch: async () => { throw new Error(`boom ${TOKEN}`); } }).apply({ zoneCandidates: ["ajans.com"], records: wanted }),
  (e) => e.code === "DNS_PROVIDER_ERROR" && noToken(e));

// Oluşturma: proxied:false, TTL otomatik, token yalnız Authorization başlığında
st = fakeCloudflare();
let out = await run(st);
assert.equal(out.applied.length, 3);
assert.equal(out.skipped.length, 0);
const posts = st.calls.filter((c) => c.method === "POST" && c.path.includes("dns_records"));
assert.equal(posts.length, 3);
for (const p of posts) { assert.equal(p.body.proxied, false); assert.equal(p.body.ttl, 1); }
assert.ok(st.calls.every((c) => c.auth === `Bearer ${TOKEN}`));
assert.ok(st.calls.every((c) => !c.path.includes(TOKEN) && !JSON.stringify(c.body).includes(TOKEN)));

// Aynısı varsa atlanır (TXT tırnaklı dönse de)
st = fakeCloudflare({ records: [
  { name: "_deployvera.ajans.com", type: "TXT", content: '"deployvera-verification=abc"' },
  { name: "ajans.com", type: "A", content: "203.0.113.10" },
  { name: "www.ajans.com", type: "CNAME", content: "app.deployvera.app" },
] });
out = await run(st);
assert.equal(out.applied.length, 0);
assert.equal(out.skipped.length, 3);
assert.equal(st.calls.filter((c) => c.method !== "GET").length, 0);

// Çakışma: apex'te eski A + www'de farklı CNAME; ilgisiz kayıtlar (SPF, MX, başka ad)
const unrelated = [
  { name: "ajans.com", type: "TXT", content: "v=spf1 include:_spf.google.com ~all" },
  { name: "ajans.com", type: "MX", content: "mx.google.com" },
  { name: "blog.ajans.com", type: "A", content: "198.51.100.7" },
];
st = fakeCloudflare({ records: [
  ...unrelated,
  { name: "ajans.com", type: "A", content: "198.51.100.99" },
  { name: "www.ajans.com", type: "CNAME", content: "eski.example.com" },
] });
const before = JSON.stringify(st.records);
await assert.rejects(run(st), (e) => {
  assert.equal(e.code, "DNS_RECORD_CONFLICT");
  assert.deepEqual(e.conflicts.map((c) => [c.type, c.name, c.existing]).sort(), [["A", "ajans.com", "198.51.100.99"], ["CNAME", "www.ajans.com", "eski.example.com"]]);
  assert.equal(e.conflicts[0].wanted.purpose, "ROUTING");
  assert.ok(!("id" in e.conflicts[0]));
  return noToken(e);
});
assert.equal(JSON.stringify(st.records), before, "izinsiz yazma/silme yok");
assert.equal(st.calls.filter((c) => c.method !== "GET").length, 0);

// replaceConflicts: yalnız çakışanlar silinir, diğer adlara dokunulmaz
out = await run(st, { replaceConflicts: true });
assert.equal(out.applied.length, 3);
const dels = st.calls.filter((c) => c.method === "DELETE");
assert.equal(dels.length, 2);
for (const keep of unrelated) assert.ok(st.records.some((r) => r.name === keep.name && r.type === keep.type && r.content === keep.content), `${keep.type} ${keep.name} korunmalı`);
assert.ok(!st.records.some((r) => r.content === "198.51.100.99" || r.content === "eski.example.com"));
assert.ok(st.calls.every((c) => !/blog\.ajans\.com/.test(c.path)), "dokunulmayan ad sorgulanmaz");

// Apex'te CNAME varken A istenir → çakışma; TXT adında CNAME → çakışma
st = fakeCloudflare({ records: [{ name: "ajans.com", type: "CNAME", content: "x.example.com" }, { name: "_deployvera.ajans.com", type: "CNAME", content: "y.example.com" }] });
await assert.rejects(run(st), (e) => e.conflicts.length === 2);

console.log("cloudflare-dns smoke OK");
