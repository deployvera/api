import assert from "node:assert/strict";

process.env.SESSION_SECRET = "session-smoke-secret-that-is-long-enough";
process.env.NODE_ENV = "production";
process.env.COOKIE_PATH = "/backend/api";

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
  nextCalled = true;
});

assert.equal(nextCalled, true);
assert.deepEqual(request.user, account);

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

  throw new Error("Kimliksiz istekte next çağrılmamalı");
});

assert.equal(responseStatus, 401);
assert.equal(responseBody.code, "NO_SESSION");

let cookie;
const cookieResponse = {
  cookie(name, value, options) {
    cookie = { name, value, options };
  },
  clearCookie(name, options) {
  },
};

setRefreshCookie(cookieResponse, "refresh-token", { remembered: true, ttlSeconds: 60 });
assert.equal(cookie.options.secure, true);
assert.equal(cookie.options.httpOnly, true);

clearRefreshCookie(cookieResponse);

console.log("session smoke: ok");
