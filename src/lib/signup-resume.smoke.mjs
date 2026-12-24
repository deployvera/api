import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";

// Doğrulanmamış hesap çıkmazı: giriş, tekrar kayıt ve şifre sıfırlama taze kod göndermeli (destek geri bildirimi).
const source = appSource;
const block = (re, label) => { const m = source.match(re)?.[0]; assert.ok(m, `${label} bulunmalı`); return m; };

// Kod süresi 5 dk'dan uzun, ama sınırlı.
assert.match(source, /n >= 60 && n <= 1800 \? n : 600/, "OTP süresi varsayılan 600 sn, 60..1800 sınırlı");

// Ortak yol: adres kısıtı + issueOtp, geliştirme kodu sızdırılmaz.
const helper = block(/const sendPendingOtp = async[\s\S]*?\n};\n/, "sendPendingOtp");
assert.ok(helper.indexOf("otpThrottle().reserve") < helper.indexOf("issueOtp("), "önce adres kısıtı, sonra kod");
assert.match(helper, /otp: _devOtp/, "geliştirme kodu yanıta taşınmaz");

// Giriş: yalnızca parola doğrulandıktan SONRA (generic hata dalının altında) kod gider.
const login = block(/router\.post\("\/login"[\s\S]*?\n}\);\n/, "login");
assert.ok(login.indexOf("INVALID_CREDENTIALS") < login.indexOf("sendPendingOtp("), "kod, parola doğrulamasından sonra gönderilir");
assert.match(login, /user\.status === "PENDING_VERIFICATION"/);

// Tekrar kayıt: parola/profil yazılmaz, SUSPENDED IDENTITY_TAKEN'da kalır.
const reg = block(/router\.post\("\/register"[\s\S]*?\n}\);\n/, "register");
const resume = reg.indexOf("sendPendingOtp(");
assert.ok(resume > -1 && resume < reg.indexOf("auth_register("), "devam yolu hesap oluşturmadan önce döner");
assert.match(reg, /status === "PENDING_VERIFICATION"/, "yalnızca PENDING hesap devam ettirilir");
assert.ok(reg.lastIndexOf("IDENTITY_TAKEN") > resume, "diğer durumlar IDENTITY_TAKEN olarak kalır");
const resumeBranch = reg.slice(reg.indexOf("const [pending]"), reg.indexOf("auth_identity_exists") > 0 ? reg.indexOf("Toplu kayıt") : undefined);
assert.ok(!/UPDATE users|hashedPassword|bcrypt/.test(resumeBranch), "devam yolu parolayı değiştirmez");

const reset = fs.readFileSync(new URL("./password-reset.js", import.meta.url), "utf8");
assert.match(reset, /user\.status === "PENDING_VERIFICATION"/);
assert.ok(reset.indexOf("auth_set_password") < reset.indexOf("auth_mark_verified"), "doğrulama jeton harcandıktan sonra");

// Turnstile hâlâ kayıt ve yeniden gönderimde.
assert.match(source, /router\.post\("\/register"[^\n]*turnstileGate/);
assert.match(source, /router\.post\("\/resend-otp"[^\n]*turnstileGate/);

console.log("signup resume smoke ok");
