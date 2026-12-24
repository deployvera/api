import assert from "node:assert/strict";
import { extractHeaderGeo, extractReferrerHost, isPublicIp, lookupIpGeo, normalizeIp } from "./geo-ip.js";

assert.equal(normalizeIp("::ffff:81.2.69.142"), "81.2.69.142");
assert.equal(isPublicIp("127.0.0.1"), false);
assert.equal(isPublicIp("100.64.0.1"), false);
assert.equal(isPublicIp("192.168.1.6"), false);
assert.equal(isPublicIp("81.2.69.142"), true);

const hdrGeo = extractHeaderGeo({ "cf-ipcountry": "tr", "cf-ipcity": "Istanbul", "cf-region": "Istanbul" });
assert.deepEqual(hdrGeo, {
  countryCode: "TR",
  countryName: null,
  region: "Istanbul",
  city: "Istanbul",
  isp: null,
  org: null,
  timezone: null,
});

assert.equal(extractReferrerHost({ headers: { referer: "https://www.google.com/search?q=deployvera" } }), "google.com");
assert.equal(extractReferrerHost({ headers: { referer: "https://deployvera.com/pricing" } }), null);
assert.equal(extractReferrerHost({ body: { referrerHost: "https://x.com/deployvera" } }), "x.com");

let fetches = 0;
const resolved = await lookupIpGeo("81.2.69.142", {
  db: null,
  persist: false,
  fetchImpl: async () => {
    fetches += 1;
    return new Response(JSON.stringify({
      success: true,
      country_code: "TR",
      country: "Turkey",
      region: "Istanbul",
      city: "Istanbul",
      connection: { isp: "Turk Telekom", org: "TTNet" },
      timezone: { id: "Europe/Istanbul" },
    }), { status: 200 });
  },
});
assert.equal(resolved.countryCode, "TR");
assert.equal(resolved.city, "Istanbul");
assert.equal(resolved.isp, "Turk Telekom");

// İkinci sorguda bellek önbelleğinden dönmeli.
const cached = await lookupIpGeo("81.2.69.142", { db: null, persist: false, fetchImpl: async () => { fetches += 1; return new Response("{}"); } });
assert.equal(cached.city, "Istanbul");
assert.equal(fetches, 1);

console.log("geo-ip smoke ok");

// POST /measurement/visit kaydı: ReferenceError (eksik import) regresyonunu yakalar.
{
  const { recordVisitorPageView } = await import("./geo-ip.js");
  const calls = [];
  const db = (strings, ...values) => { calls.push({ sql: strings.join("?"), values }); return Promise.resolve([]); };
  const mk = (ip, body, headers = {}) => ({ headers: { "x-forwarded-for": ip, ...headers }, body, ip, socket: { remoteAddress: ip }, get: (h) => ({ "user-agent": "smoke-ua", ...headers })[h.toLowerCase()] });
  const noNet = async () => { throw new Error("offline"); };

  assert.equal(await recordVisitorPageView(mk("127.0.0.1", { path: "/tr" }), { db, fetchImpl: noNet }), "skipped");
  assert.equal(await recordVisitorPageView(mk("81.2.69.142", { path: "/tiramisu/x" }), { db, fetchImpl: noNet }), "skipped");
  assert.equal(calls.length, 0);
  const out = await recordVisitorPageView(mk("100.64.0.1", { path: "/tr?x=1", lang: "tr", source: "x" }, { "cf-ipcountry": "tr" }), { db, fetchImpl: noNet });
  assert.equal(out, "recorded");
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /geo_record_visitor_page_view/);
  assert.ok(calls[0].values.includes("/tr"));
  assert.ok(calls[0].values.includes("TR"));

  // K4: işaret alanları — tip, uzunluk, kontrol karakteri ve biçim denetimi; fazladan alanlar yok sayılır
  calls.length = 0;
  await recordVisitorPageView(mk("100.64.0.1", {
    path: "/a\u0000b\nc#frag", lang: "tr\u0000", source: "s".repeat(500), medium: { x: 1 }, campaign: "c\u0007amp\n".repeat(100),
    referrerHost: "Evil.Example.com/<script>", extra: "X".repeat(10_000), userId: "00000000-0000-0000-0000-000000000000",
  }), { db, fetchImpl: noNet });
  assert.equal(calls.length, 1);
  const [ipV, pathV, uidV, , , , , , langV, sourceV, mediumV, campaignV, refV] = calls[0].values;
  assert.equal(pathV, "/abc");
  assert.equal(uidV, null, "kullanıcı kimliği gövdeden alınmaz");
  assert.equal(langV, "tr");
  assert.equal(sourceV.length, 80);
  assert.equal(mediumV, null);
  assert.ok(campaignV.length <= 120 && !/[\u0000-\u001f]/.test(campaignV));
  assert.equal(refV, "evil.example.comscript");
  assert.ok(!calls[0].values.some((v) => typeof v === "string" && v.length > 300), "hiçbir alan 300 karakteri aşmamalı");

  const { cleanBeaconLang, cleanBeaconPath, cleanBeaconText } = await import("./geo-ip.js");
  for (const bad of ["<script>", "xx_yy", "a".repeat(40), "tr tr", "", 5, null, undefined, {}]) assert.equal(cleanBeaconLang(bad), null, String(bad));
  for (const good of ["tr", "en-US", "zh-Hans-CN"]) assert.equal(cleanBeaconLang(good), good);
  assert.equal(cleanBeaconPath(["/x"]), "/");
  assert.equal(cleanBeaconPath("javascript:alert(1)"), "/");
  assert.equal(cleanBeaconPath("/" + "a".repeat(500)).length, 200);
  assert.equal(cleanBeaconText("  \u0000  ", 10), null);
}
process.exit(0);
