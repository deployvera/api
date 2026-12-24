import crypto from "crypto";
import sql from "../config/db.js";
import { withUser } from "./db-context.js";

/**
 * Refresh token yaşam döngüsü.
 *
 * Ham jeton yalnızca istemcinin çerezinde yaşar; burada ve veritabanında
 * SHA-256 özeti dolaşır (bkz. db/004_refresh_tokens.sql). Jeton 48 rastgele
 * bayt olduğu için bcrypt gibi yavaş bir özet gerekmiyor — parolaların
 * aksine tahmin edilebilir bir arama uzayı yok.
 */

/** Beni hatırla işaretliyse jeton bu kadar yaşar. */
export const REMEMBER_TTL_SECONDS = Number(
  process.env.REFRESH_TOKEN_TTL_SECONDS || 60 * 60 * 24 * 30,
);

/**
 * İşaretli değilse: tarayıcı kapanınca çerez zaten silinir, ama sunucu
 * tarafında da kısa tutuyoruz ki çerez bir şekilde kalıcılaşsa bile
 * jeton uzun süre geçerli olmasın.
 */
export const SESSION_TTL_SECONDS = Number(
  process.env.REFRESH_TOKEN_SESSION_TTL_SECONDS || 60 * 60 * 12,
);

/**
 * Rotasyon yarış payı.
 *
 * Aynı çerezi paylaşan iki sekme aynı anda tazeleme isteyebilir; ikincisi
 * artık iptal edilmiş jetonu sunar. Bu saldırı değil. Bu pencere içinde
 * iptal edilmiş jeton "iyi niyetli yarış" sayılır: erişim jetonu verilir
 * ama rotasyon tekrarlanmaz ve çerez değiştirilmez (kazanan sekme çerezi
 * zaten güncellemiştir). Pencere dışındaki kullanım çalıntı sayılır.
 */
const REUSE_GRACE_SECONDS = Number(process.env.REFRESH_REUSE_GRACE_SECONDS || 30);

const makeToken = () => crypto.randomBytes(48).toString("base64url");
const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");

const ttlFor = (remembered) => (remembered ? REMEMBER_TTL_SECONDS : SESSION_TTL_SECONDS);

/** Fonksiyon dönüşünü panelin beklediği kullanıcı gövdesine indirger. */
const toUser = (id, row) => ({
  id,
  email: row.email,
  name: row.name,
  surname: row.surname,
  role: row.role,
  status: row.status,
  created_at: row.created_at,
});

import { clientIp } from "./rate-limit.js";
import { legacyTokenAcceptable } from "./cookies.js";

/** İstek üstbilgilerinden cihaz bilgisi — oturum listesinde gösterilir. */
export function deviceInfoFrom(req) {
  const userAgent = (req.headers["user-agent"] || "").slice(0, 300) || null;
  // Doğrulanmış iç vekil (Traefik/HAProxy) ve Cloudflare kenar başlığından geçmiş gerçek IP'yi kullan.
  const resolved = clientIp(req);
  const ip = resolved && resolved !== "unknown" ? resolved : null;
  return { userAgent, ip };
}

/**
 * Yeni oturum başlatır (taze giriş). Yeni bir aile açar.
 * Ham jetonu YALNIZCA burada ve rotasyonda görürüz; çağıran onu çereze yazar.
 */
export async function startSession(userId, { remembered, userAgent, ip }) {
  const token = makeToken();
  const ttl = ttlFor(remembered);
  const expiresAt = new Date(Date.now() + ttl * 1000);

  const [row] = await sql`
    SELECT * FROM auth_refresh_create(
      ${null}, ${userId}, ${hashToken(token)}, ${expiresAt}, ${null},
      ${Boolean(remembered)}, ${userAgent}, ${ip}
    )
  `;

  return { token, ttlSeconds: ttl, familyId: row.family_id, expiresAt: row.expires_at };
}

export const REFRESH_OUTCOME = {
  /** Jeton bilinmiyor ya da süresi geçmiş — yeniden giriş gerekir. */
  INVALID: "INVALID",
  /** İptal edilmiş jeton yeniden sunuldu: aile toptan iptal edildi. */
  REUSED: "REUSED",
  /** Hesap ACTIVE değil (askıda/silinmiş). */
  INACTIVE: "INACTIVE",
  /** İki sekmenin yarışı — erişim jetonu ver, rotasyon yapma. */
  RACE: "RACE",
  /** Normal akış: eski jeton iptal, yenisi verildi. */
  ROTATED: "ROTATED",
};

/**
 * Jetonu doğrular ve döndürür.
 *
 * Önce ATOMİK olarak "harcamayı" deniyoruz (auth_refresh_claim): tek UPDATE
 * ile jetonu iptal edip satırı alıyoruz. Boş dönerse jeton ya yok, ya süresi
 * geçmiş, ya da başkası tarafından harcanmış — hangisi olduğunu ayırt etmek
 * için o zaman okuyoruz.
 *
 * Dönüş `{ outcome, user?, token?, ttlSeconds? }`. `token` yalnızca ROTATED
 * durumunda dolu olur; çağıran çerezi yalnızca o zaman yazmalı.
 */
export async function rotateSession(rawToken, { userAgent, ip }) {
  const tokenHash = hashToken(rawToken);
  // Yerine geçecek kaydın kimliğini önceden üretiyoruz: talep UPDATE'i hem
  // iptali hem zincir işaretini aynı anda yazabilsin (bkz. auth_refresh_claim).
  const nextId = crypto.randomUUID();
  const [claimed] = await sql`SELECT * FROM auth_refresh_claim(${tokenHash}, ${nextId})`;

  if (claimed) {
    const user = toUser(claimed.user_id, claimed);

    if (claimed.status !== "ACTIVE") {
      // Hesap askıya alınmışsa jeton zaten harcandı; zinciri de kapatalım.
      await sql`SELECT auth_refresh_revoke_family(${claimed.family_id})`;
      return { outcome: REFRESH_OUTCOME.INACTIVE, user };
    }

    // Ömür girişteki tercihe göre uzar: "beni hatırla" kayan pencere olur,
    // işaretlenmemişse oturum jetonu 12 saati aşmaz.
    const ttl = ttlFor(claimed.remembered);
    const nextToken = makeToken();
    const expiresAt = new Date(Date.now() + ttl * 1000);

    await sql`
      SELECT * FROM auth_refresh_create(
        ${nextId}, ${claimed.user_id}, ${hashToken(nextToken)}, ${expiresAt},
        ${claimed.family_id}, ${claimed.remembered}, ${userAgent}, ${ip}
      )
    `;

    return {
      outcome: REFRESH_OUTCOME.ROTATED,
      user,
      token: nextToken,
      ttlSeconds: ttl,
      remembered: claimed.remembered,
    };
  }

  // Harcanamadı — nedenini öğrenelim.
  const [row] = await sql`SELECT * FROM auth_refresh_lookup(${tokenHash})`;
  if (!row) return { outcome: REFRESH_OUTCOME.INVALID };

  const user = toUser(row.user_id, row);

  if (!row.revoked_at) {
    // İptal değil ama harcanamadı → süresi geçmiş.
    return { outcome: REFRESH_OUTCOME.INVALID };
  }

  const sinceRevoke = (Date.now() - new Date(row.revoked_at).getTime()) / 1000;

  // Çıkış ya da "cihazı düşür" ile sona ermiş oturum: alarm yok, sadece
  // yeniden giriş. Bunu saldırı saymak, normal çıkışta kullanıcıya güvenlik
  // uyarısı göstermek olurdu.
  if (["LOGOUT", "REVOKED", "SECURITY_COOKIE_SCOPE"].includes(row.revoked_reason)) {
    return { outcome: REFRESH_OUTCOME.INVALID };
  }

  // Zaten tespit edilmiş bir saldırının artığı; aile çoktan düştü.
  if (row.revoked_reason === "REUSE") {
    return { outcome: REFRESH_OUTCOME.REUSED, user };
  }

  // Buradan sonrası yalnızca rotasyonla düşmüş jetonlar.
  if (sinceRevoke <= REUSE_GRACE_SECONDS) {
    // Sekme yarışı: kazanan sekme çerezi zaten yeniledi.
    if (row.status !== "ACTIVE") return { outcome: REFRESH_OUTCOME.INACTIVE, user };
    // Çıkış / şifre sıfırlama / cihaz düşürme ailenin son jetonunu iptal ettiyse
    // eski (ROTATED) jeton artık yarış sayılmaz: oturum bitmiştir.
    const [{ auth_refresh_family_active: familyActive }] = await sql`
      SELECT auth_refresh_family_active(${row.family_id})
    `;
    if (!familyActive) return { outcome: REFRESH_OUTCOME.INVALID };
    return { outcome: REFRESH_OUTCOME.RACE, user };
  }

  // Çalıntı jeton: zincirin tamamı düşer, meşru kullanıcı da dahil.
  const [{ auth_refresh_revoke_family: revoked }] = await sql`
    SELECT auth_refresh_revoke_family(${row.family_id})
  `;
  console.warn(
    `[auth] refresh token yeniden kullanıldı — aile ${row.family_id} iptal edildi (${revoked} jeton)`,
  );
  return { outcome: REFRESH_OUTCOME.REUSED, user };
}

/**
 * OAuth dönüşü gibi Authorization başlığı taşımayan üst-seviye tarayıcı
 * yönlendirmelerinde, HttpOnly refresh çerezinin hâlâ aktif hangi kullanıcıya
 * ait olduğunu doğrular. Jetonu harcamaz veya döndürmez.
 */
export async function activeSessionUser(rawToken) {
  if (!rawToken) return null;
  const [row] = await sql`SELECT * FROM auth_refresh_lookup(${hashToken(rawToken)})`;
  if (!row || row.revoked_at || new Date(row.expires_at).getTime() <= Date.now()) return null;
  if (row.status !== "ACTIVE") return null;
  return row.user_id;
}

/** Çıkış isteğindeki jetonun sahibini döndürür; çağıran tüm cihazları da kapatabilir. */
export async function endSession(rawToken) {
  if (!rawToken) return null;
  const hash = hashToken(rawToken);
  const [session] = await sql`SELECT * FROM auth_refresh_lookup(${hash})`;
  await sql`SELECT auth_refresh_revoke(${hashToken(rawToken)})`;
  return session?.user_id ?? null;
}

/** Kullanıcının tüm cihazlarındaki refresh token zincirlerini iptal eder. */
export async function revokeAllSessions(userId) {
  if (!userId) return 0;
  const [{ auth_refresh_revoke_user: revoked }] = await sql`
    SELECT auth_refresh_revoke_user(${userId})
  `;
  return Number(revoked ?? 0);
}

/**
 * Kullanıcının cihaz oturumları. Kimlik doğrulandıktan sonra çağrıldığı
 * için RLS üzerinden gidiyor — `WHERE user_id` yok, politika sınırlıyor.
 */
export function listSessions(userId) {
  return withUser(userId, (tx) => tx`
    SELECT id, user_agent, ip, remembered, created_at, expires_at, revoked_at
    FROM refresh_tokens
    WHERE revoked_at IS NULL AND expires_at > NOW()
    ORDER BY created_at DESC
  `);
}

/** Tek cihazı uzaktan düşürür. RLS başkasının satırına dokunmayı engeller. */
export async function revokeSessionById(userId, sessionId) {
  const rows = await withUser(userId, (tx) => tx`
    UPDATE refresh_tokens SET revoked_at = NOW(), revoked_reason = 'REVOKED'
    WHERE id = ${sessionId} AND revoked_at IS NULL
    RETURNING id
  `);
  return rows.length > 0;
}

/**
 * Eski adlı (`deployvera_refresh`) çerezle gelen jeton kabul edilebilir mi?
 * Jetonun açılış anı satırda ayrı dönmediği için `expires_at − ömür` ile
 * türetilir (ömür env ile sonradan değişirse küçük sapma olur; bu da
 * yalnız birkaç saatlik fark demektir).
 */
export async function legacyCookieSessionAcceptable(rawToken, nowMs = Date.now()) {
  if (!rawToken) return false;
  const [row] = await sql`SELECT * FROM auth_refresh_lookup(${hashToken(rawToken)})`;
  if (!row) return false;
  const createdAtMs = new Date(row.expires_at).getTime() - ttlFor(row.remembered) * 1000;
  return legacyTokenAcceptable({
    createdAtMs,
    maxTtlSeconds: Math.max(REMEMBER_TTL_SECONDS, SESSION_TTL_SECONDS),
    nowMs,
  });
}
