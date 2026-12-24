import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";

// Doğrulama kodu, posta alamayan bir alan adına (MX/A kaydı yok) gönderilmez.
const source = appSource;
const issueOtp = source.match(/const issueOtp = async \(user[\s\S]*?\n};\n/)?.[0] ?? "";
assert.ok(issueOtp, "issueOtp bulunmalı");

const check = issueOtp.indexOf("checkEmailDomain(");
const gate = issueOtp.indexOf("reserveAuthMail(");
const send = issueOtp.indexOf("sendOtpMail(");
assert.ok(check > -1, "kod göndermeden önce alan adı kontrol edilir");
assert.ok(check < gate && check < send, "kontrol, gönderim kotasından ve SMTP'den önce yapılır");
assert.match(issueOtp, /channel === "EMAIL"/, "yalnızca e-posta kanalında kontrol edilir");
assert.match(issueOtp, /otpDelivered: false/, "gönderilmeyen kod teslim edilmiş sayılmaz");

console.log("otp email domain smoke ok");
