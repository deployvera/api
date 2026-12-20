import assert from "node:assert/strict";

process.env.SESSION_SECRET = "session-smoke-secret-that-is-long-enough";
process.env.NODE_ENV = "production";
process.env.COOKIE_PATH = "/backend/api";
process.env.COOKIE_DOMAIN = ".deployvera.com";

const {
  issueToken,
  requireAuth,
  setAccessTokenRevocationLookup,
  verifyToken,
} = await import("./session.js");
const { setRefreshCookie, clearRefreshCookie } = await import("./cookies.js");

// Express, length === 4 olan middleware'i error handler sayıp normal isteklerde
// çalıştırmaz. Bu kontrol canlıdaki req.user === undefined regresyonunu yakalar.
assert.equal(requireAuth.length, 3);

const account = {
  id: "dfc43a39-6c2b-46dd-b7c2-3e1e1299a813",
  email: "admin@example.com",
  role: "admin",
};
const { token } = issueToken(account);

let nextCalled = false;
const request = { headers: { authorization: `Bearer ${token}` } };
await requireAuth(request, {}, () => {
  nextCalled = true;
});

assert.equal(nextCalled, true);
assert.deepEqual(request.user, account);

// Aynı istekte ikinci requireAuth çağrısı iptal denetimini tekrarlamamalı;
// ama yeni bir istek (yeni req nesnesi) her seferinde yeniden doğrulanmalı.
let revocationChecks = 0;
setAccessTokenRevocationLookup(async () => { revocationChecks += 1; return false; });
const chained = { headers: { authorization: `Bearer ${token}` } };
let chainedNext = 0;
await requireAuth(chained, {}, async () => {
  chainedNext += 1;
  await requireAuth(chained, {}, () => { chainedNext += 1; });
});
assert.equal(chainedNext, 2);
assert.equal(revocationChecks, 1);
await requireAuth({ headers: { authorization: `Bearer ${token}` } }, {}, () => {});
assert.equal(revocationChecks, 2);
setAccessTokenRevocationLookup(null);

// Çıkışta Redis kara listesine alınan erişim jetonu, imzası ve süresi
// geçerli olsa bile middleware tarafından anında reddedilmeli.
const issuedPayload = verifyToken(token);
setAccessTokenRevocationLookup(async (payload) => payload.jti === issuedPayload.jti);
let revokedStatus;
let revokedBody;
await requireAuth(
  { headers: { authorization: `Bearer ${token}` } },
  {
    status(value) { revokedStatus = value; return this; },
    json(value) { revokedBody = value; return this; },
  },
  () => { throw new Error("İptal edilmiş jeton next çağırmamalı"); },
);
assert.equal(revokedStatus, 401);
assert.equal(revokedBody.code, "SESSION_REVOKED");
setAccessTokenRevocationLookup(null);

let responseStatus;
let responseBody;
const response = {
  status(value) {
    responseStatus = value;
    return this;
  },
  json(value) {
    responseBody = value;
    return this;
  },
};

await requireAuth({ headers: {} }, response, () => {
  throw new Error("Kimliksiz istekte next çağrılmamalı");
});

assert.equal(responseStatus, 401);
assert.equal(responseBody.code, "NO_SESSION");

let concealed = false;
await requireAuth(
  { headers: {} },
  {},
  () => { throw new Error("Gizlenen istekte next çağrılmamalı"); },
  () => { concealed = true; return "not-found"; },
);
assert.equal(concealed, true);
assert.equal(requireAuth.length, 3, "özel ret yanıtı Express middleware imzasını değiştirmemeli");

let cookie;
const cleared = [];
const cookieResponse = {
  cookie(name, value, options) {
    cookie = { name, value, options };
  },
  clearCookie(name, options) {
    cleared.push({ name, options });
  },
};

setRefreshCookie(cookieResponse, "refresh-token", { remembered: true, ttlSeconds: 60 });
// `__Host-` çerezi Path=/ ister; COOKIE_PATH yalnız eski adlı çerezin silinmesinde kullanılır.
assert.equal(cookie.name, "__Host-deployvera_refresh");
assert.equal(cookie.options.path, "/");
assert.equal(cleared.find((c) => c.name === "deployvera_refresh" && !c.options.domain).options.path, "/backend/api");
assert.equal(cookie.options.secure, true);
assert.equal(cookie.options.httpOnly, true);
assert.equal(cookie.options.domain, undefined);
assert.equal(cleared.at(-1).options.domain, ".deployvera.com");

clearRefreshCookie(cookieResponse);
assert.equal(cleared.at(-2).options.path, "/backend/api");
assert.equal(cleared.at(-2).options.domain, undefined);
assert.equal(cleared.at(-1).options.domain, ".deployvera.com");

console.log("session smoke: ok");
