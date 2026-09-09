import assert from "node:assert/strict";

process.env.SESSION_SECRET = "session-smoke-secret-that-is-long-enough";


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

console.log("session smoke: ok");
