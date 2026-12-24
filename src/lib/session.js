import crypto from "crypto";
import dotenv from "dotenv";
import {
  agentTokensEnabled, checkPatAccess, checkPatPathPrefilter, hashPatToken, isPatCandidate, parsePatToken, patDisplayPrefix,
} from "./personal-access-tokens.js";
import { agentOAuthEnabled, isOauthAccessCandidate, parseOauthAccessToken } from "./agent-oauth.js";
import { carriesAssistantScheme } from "./assistant-tokens.js";
import { reportAuthFailureForRequest } from "./glitchtip/report.js";
import { tailnetTokenRejection } from "./tailnet-auth.js";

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

// Ajan anahtarı (dvp_) ve OAuth jetonu (dvo_) sahibinin hesabı engelli mi? (Örnek Workspace: süresi dolmuş /
// kapatılmış geçici hesap.) Engel kodunu ya da null döner; hata fırlatırsa istek reddedilir.
let agentAccountBlockLookup = async () => null;

export function setAgentAccountBlockLookup(lookup) {
  agentAccountBlockLookup = typeof lookup === "function" ? lookup : async () => null;
}

const ACTIVITY_TOUCH_INTERVAL_MS = 60_000;
const activityTouchLast = new Map();
let userActivityTouch = () => {};

export function setUserActivityTouch(fn) {
  userActivityTouch = typeof fn === "function" ? fn : () => {};
}

function touchUserActivity(userId) {
  if (!userId) return;
  const now = Date.now();
  const prev = activityTouchLast.get(userId) || 0;
  if (now - prev < ACTIVITY_TOUCH_INTERVAL_MS) return;
  if (activityTouchLast.size > 5000) activityTouchLast.clear();
  activityTouchLast.set(userId, now);
  try {
    void Promise.resolve(userActivityTouch(userId)).catch(() => {});
  } catch {
    // Arka plan dokunuşu hiçbir isteği düşürmez.
  }
}

const b64url = (buffer) => Buffer.from(buffer).toString("base64url");

function sign(payloadB64) {
  return crypto.createHmac("sha256", SECRET).update(payloadB64).digest("base64url");
}

/** `claims`: yalnız tailnet oturumu için `{ amr: "tailscale", sid, tsStart }` (bkz. tailnet-auth.js). */
export function issueToken(user, claims = {}) {
  const payload = {
    ...claims,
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

/**
 * Askıdaki hesaplar için yalnızca kısıtlı itiraz/destek talebi açmaya yarayan
 * tek amaçlı 15 dakikalık imzalı jeton üretir; Bearer oturumu açmaz.
 */
export function issueSuspendedSupportToken(user) {
  const payload = {
    sub: user.id,
    email: user.email,
    purpose: "SUSPENDED_SUPPORT",
    exp: Math.floor(Date.now() / 1000) + 15 * 60,
  };
  const payloadB64 = b64url(JSON.stringify(payload));
  return `${payloadB64}.${sign(payloadB64)}`;
}

export function verifySuspendedSupportToken(token) {
  const payload = verifyToken(token);
  if (!payload || payload.purpose !== "SUSPENDED_SUPPORT" || typeof payload.email !== "string") {
    return null;
  }
  return payload;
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
 * PAT deposu (veritabanı + hız sınırı) dışarıdan bağlanır; session.js DB'siz kalır.
 * Bağlanmamışsa PAT istekleri kapalı kalır (503), asla izin verilmez.
 *   lookup(hash) -> {id, userId, email, scopes} | null   (hata fırlatabilir)
 *   touch(id)    -> son kullanım damgası (fire-and-forget)
 *   limit(req, res, patId) -> true: devam; false: yanıt zaten yazıldı
 */
let patStore = null;

export function setPatStore(store) {
  patStore = store && typeof store.lookup === "function" ? store : null;
}

// GlitchTip yan kanalı: yanıt değişmez. Hesap tanımlayıcısı yalnız jetonun gösterim öneki (arayüzde de görünen, sır olmayan kısım).
const patInvalid = (req, res, account = "") => {
  reportAuthFailureForRequest(req, { kind: "token_invalid", outcome: "PAT_INVALID", account });
  return res.status(401).json({
    status: "Invalid or expired access key",
    code: "PAT_INVALID",
  });
};

async function authenticatePat(req, res, next, token) {
  // dvp_ (kişisel anahtar) ve dvo_ (OAuth erişim jetonu) aynı yoldan geçer; yalnız bayrak/arama farklıdır.
  const kind = isOauthAccessCandidate(token) ? "oauth" : "pat";
  if (kind === "oauth" ? !agentOAuthEnabled() : !agentTokensEnabled()) {
    return res.status(401).json({ status: "Agent access keys are disabled", code: "PAT_DISABLED" });
  }
  const parsed = kind === "oauth" ? parseOauthAccessToken(token) : parsePatToken(token);
  if (!parsed) return patInvalid(req, res);

  let record;
  try {
    if (!patStore) throw new Error("PAT deposu bağlı değil");
    const hash = hashPatToken(parsed);
    // Aynı istekte (router.use ön katmanı + rota) ikinci veritabanı turu yapılmaz.
    if (req.patLookup && req.patLookup.hash === hash) record = req.patLookup.record;
    else {
      record = await patStore.lookup(hash, kind);
      req.patLookup = { hash, record };
    }
  } catch (error) {
    // Arama başarısızsa asla "izin ver" yok; yalnız önek günlüğe yazılır.
    console.error(`[auth] erişim anahtarı doğrulanamadı (${patDisplayPrefix(parsed)}):`, error.message);
    return res.status(503).json({ status: "Authentication temporarily unavailable", code: "AUTH_UNAVAILABLE" });
  }
  if (!record) return patInvalid(req, res, patDisplayPrefix(parsed));

  // Hesap durumu periyodik işi beklemeden her istekte denetlenir (kısa önbellekli).
  let blocked;
  try {
    blocked = await agentAccountBlockLookup(record.userId);
  } catch (error) {
    console.error(`[auth] erişim anahtarı sahibinin durumu denetlenemedi (${patDisplayPrefix(parsed)}):`, error.message);
    return res.status(503).json({ status: "Authentication temporarily unavailable", code: "AUTH_UNAVAILABLE" });
  }
  if (blocked) {
    return res.status(401).json({ status: blocked === "ACCOUNT_EXPIRED" ? "Account has expired" : "Account is disabled", code: blocked });
  }

  // Paylaşımlı hizmet katmanı (router.use) rota eşleşmeden requireAuth'u çağırır; o aşamada
  // yalnız somut yol ön süzgeci uygulanır, hız sınırı/son kullanım yazılmaz. Rota
  // seviyesindeki requireAuth kesin kararı (rota deseni + kapsam) yine verir.
  const routeResolved = typeof req.route?.path === "string";
  const access = routeResolved
    ? checkPatAccess({ method: req.method, baseUrl: req.baseUrl, routePath: req.route.path, scopes: record.scopes })
    : checkPatPathPrefilter({ method: req.method, path: `${req.baseUrl || ""}${req.path || ""}`, scopes: record.scopes });
  if (!access.ok) {
    return res.status(access.status).json({
      status: access.code === "PAT_SCOPE_MISSING" ? "Access key lacks the required scope" : "Route not available to access keys",
      code: access.code,
      ...(access.scope ? { scope: access.scope } : {}),
    });
  }

  if (!routeResolved) {
    req.user = { id: record.userId, email: record.email, role: "user" };
    req.pat = patContext(record, kind);
    return next();
  }

  try {
    if (patStore.limit && !(await patStore.limit(req, res, record.id))) return undefined;
  } catch (error) {
    console.error(`[auth] erişim anahtarı hız sınırı başarısız (${patDisplayPrefix(parsed)}):`, error.message);
    return res.status(503).json({ status: "Authentication temporarily unavailable", code: "AUTH_UNAVAILABLE" });
  }

  try { void Promise.resolve(patStore.touch?.(record.id, kind)).catch(() => {}); } catch { /* fire-and-forget */ }
  touchUserActivity(record.userId);
  // PAT hiçbir zaman yönetici yetkisi taşımaz.
  req.user = { id: record.userId, email: record.email, role: "user" };
  req.pat = patContext(record, kind);
  return next();
}

const patContext = (record, kind) => ({
  id: record.id, scopes: record.scopes, kind,
  requireDeployApproval: record.requireDeployApproval === true, label: record.label || "",
});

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
  // Veyra asistan jetonu (dvra_...) yalnız /api/assistant/v1 için geçerlidir;
  // oturum gerektiren hiçbir uçta, özellikle durum değiştirenlerde, kabul edilmez.
  if (carriesAssistantScheme(header)) {
    return options[0]
      ? reject()
      : res.status(401).json({ status: "Unauthorized", code: "ASSISTANT_TOKEN_NOT_ACCEPTED" });
  }
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (isPatCandidate(token) || isOauthAccessCandidate(token)) return authenticatePat(req, res, next, token);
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

  // Tailnet jetonu genel dinleyicide ya da kimlik eşlemesi düşmüşse geçmez.
  const tailnetRejection = tailnetTokenRejection(payload, req);
  if (tailnetRejection) {
    if (options[0]) return reject();
    // SESSION_REVOKED: panel bir kez tazeler; tailnet kimliği hâlâ eşliyse yeni oturum alır.
    return res.status(401).json({ status: "Session has ended", code: "SESSION_REVOKED", reason: tailnetRejection });
  }

  req.user = { id: payload.sub, email: payload.email, role: payload.role };
  req.authMethod = payload.amr || "password";
  req.authJti = payload.jti || null;
  req.authVerified = true;
  touchUserActivity(payload.sub);
  return next();
}
