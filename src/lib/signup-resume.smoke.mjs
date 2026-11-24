import assert from "node:assert/strict";
import fs from "node:fs";

const block = (re, label) => { const m = source.match(re)?.[0]; assert.ok(m, `${label} bulunmalı`); return m; };

const helper = block(/const sendPendingOtp = async[\s\S]*?\n};\n/, "sendPendingOtp");
assert.ok(helper.indexOf("otpThrottle().reserve") < helper.indexOf("issueOtp("), "önce adres kısıtı, sonra kod");
assert.match(helper, /otp: _devOtp/, "geliştirme kodu yanıta taşınmaz");

const login = block(/router\.post\("\/login"[\s\S]*?\n}\);\n/, "login");
assert.ok(login.indexOf("INVALID_CREDENTIALS") < login.indexOf("sendPendingOtp("), "kod, parola doğrulamasından sonra gönderilir");
assert.match(login, /user\.status === "PENDING_VERIFICATION"/);

assert.match(reset, /user\.status === "PENDING_VERIFICATION"/);

console.log("signup resume smoke ok");
