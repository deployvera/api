import crypto from "crypto";
import dotenv from "dotenv";

dotenv.config();

/**
 * İmzalı oturum jetonu (HMAC-SHA256).
 *
 * RLS'in işe yaraması için `app.user_id` değerinin güvenilir bir kaynaktan
 * gelmesi gerekiyor. İstemcinin gönderdiği ham bir kullanıcı numarasıyla
 * bağlam kurulursa herkes başkasının satırını okuyabilir. Bu yüzden giriş
 * sırasında sunucu imzalı bir jeton üretiyor; panel bunu `Authorization:
 * Bearer ...` başlığında geri gönderiyor.
 *
 * Jeton normalde durum tutmaz; ancak çıkışta tekil kimliği (`jti`) kalan
 * ömrü kadar Redis kara listesine alınır ve bir sonraki istekte reddedilir.
 */

const ACCESS_TOKEN_TTL_SECONDS = Number(process.env.ACCESS_TOKEN_TTL_SECONDS || 60 * 15); // 15 minutes by default
const REFRESH_TOKEN_TTL_SECONDS = Number(process.env.REFRESH_TOKEN_TTL_SECONDS || 60 * 60 * 24 * 7); // 1 week by default

function loadSecret() {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error(
      "SESSION_SECRET en az 32 karakter olmalı. Üretmek için:\n" +
        "  node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"",
    );
  }
  return secret;
}

const SECRET = loadSecret();

// Redis bağımlılığını bu temel modüle doğrudan bağlamıyoruz: imza/çerez
// testleri ağ bağlantısı açmadan da çalışabilsin. Üretimde uygulama bu
// denetleyiciyi Redis tabanlı uygulamayla en başta kaydeder.
let accessTokenRevocationLookup = async () => false;

export function setAccessTokenRevocationLookup(lookup) {
  accessTokenRevocationLookup = typeof lookup === "function" ? lookup : async () => false;
}

const b64url = (buffer) => Buffer.from(buffer).toString("base64url");

function sign(payloadB64) {
  return crypto.createHmac("sha256", SECRET).update(payloadB64).digest("base64url");
}

  const payload = {
    sub: user.id,
    email: user.email,
    role: user.role,
    // Her erişim jetonunun tekil kimliği ve üretim anı. Çıkışta hem tekil
    // token hem aynı kullanıcının tüm tokenları anında kapatılabilir.
    jti: crypto.randomUUID(),
    issuedAt: Date.now(),
    exp: Math.floor(Date.now() / 1000) + ACCESS_TOKEN_TTL_SECONDS,
  };
  const payloadB64 = b64url(JSON.stringify(payload));
  return {
    token: `${payloadB64}.${sign(payloadB64)}`,
    expiresInSeconds: ACCESS_TOKEN_TTL_SECONDS,
  };
}

export function verifyToken(token) {
  if (typeof token !== "string" || !token.includes(".")) return null;

  const [payloadB64, signature] = token.split(".");
  if (!payloadB64 || !signature) return null;

  const expected = sign(payloadB64);
  // Sabit süreli karşılaştırma — imza tahmininde zamanlama sızıntısı olmasın.
  const given = Buffer.from(signature);
  const want = Buffer.from(expected);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;

  try {
    const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    // UUID veya string id'leri destekle
    if (!payload.sub || payload.exp * 1000 < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * Jetonu doğrulayıp `req.user`'a koyar; yoksa varsayılan olarak 401 döner.
 * Yönetim katmanı dördüncü argümanda kendi 404 yanıtını verebilir. Rest
 * parametresi Function.length'e dahil olmadığı için Express bu fonksiyonu
 * hâlâ üç parametreli normal middleware olarak görür.
 *
 * ÖNEMLİ: Express, dört parametreli middleware fonksiyonlarını hata yakalayıcı
 * (`err, req, res, next`) kabul edip normal isteklerde atlar. Bu fonksiyonun
 * imzası bu nedenle kesinlikle üç parametreli kalmalıdır.
 */
export async function requireAuth(req, res, next, ...options) {
  // Aynı istekte zincir (paylaşımlı hizmet katmanı + rota) ikinci kez çağırırsa
  // Redis denetimlerini tekrarlamayız. Bayrak yalnız bu `req` nesnesinde yaşar
  // ve başarılı bir doğrulamadan sonra konur; istekler arası önbellek yoktur.
  if (req.authVerified === true && req.user) return next();
  const reject = typeof options[0] === "function"
    ? options[0]
    : () => res.status(401).json({ status: "Unauthorized", code: "NO_SESSION" });
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  const payload = token ? verifyToken(token) : null;

  if (!payload) {
    return reject();
  }

  try {
    // Eski sürümden kalmış jti'siz jetonlar yalnız kendi kısa ömürleri
    // boyunca kabul edilir; yeni jetonların tümü anında iptal edilebilir.
    if (await accessTokenRevocationLookup(payload)) {
      if (options[0]) return reject();
      return res.status(401).json({ status: "Session has ended", code: "SESSION_REVOKED" });
    }
  } catch (error) {
    // Kara liste kontrol edilemiyorsa hassas oturumları "açık" varsaymak
    // yerine kapalı tutarız. Redis zaten oturum/MFA altyapısının parçası.
    console.error("[auth] erişim jetonu iptal denetimi başarısız:", error.message);
    return res.status(503).json({ status: "Authentication temporarily unavailable", code: "AUTH_UNAVAILABLE" });
  }

  req.user = { id: payload.sub, email: payload.email, role: payload.role };
  req.authVerified = true;
  return next();
}
