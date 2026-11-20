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
