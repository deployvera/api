import redisClient from "../config/redis.js";
import { verifyToken } from "./session.js";

/*
 * Erişim jetonları normalde durum tutmaz; bu onları hızlı kılar fakat
 * çıkıştan sonra ömürlerinin sonuna kadar kullanılabilmeleri anlamına gelir.
 * Tekil `jti` kaydına ek olarak kullanıcı-seviyesi kesim zamanı tutulur. Bu
 * sayede kullanıcı çıkış yaptığında aynı hesabın DİĞER cihazlarındaki erişim
 * tokenları da tek tek bilinmeden anında geçersiz olur.
 */
const revokedKey = (tokenId) => `auth:access-revoked:${tokenId}`;
const userRevokedAfterKey = (userId) => `auth:access-revoked-after:${userId}`;
const ACCESS_TTL_SECONDS = Number(process.env.ACCESS_TOKEN_TTL_SECONDS || 60 * 15);

export async function revokeAccessToken(rawToken) {
  const payload = verifyToken(rawToken);
  if (!payload) return null;

  const remainingSeconds = Math.ceil(payload.exp - Date.now() / 1000);
  if (payload.jti && remainingSeconds > 0) {
    await redisClient.set(revokedKey(payload.jti), "1", { EX: remainingSeconds });
  }
  return payload;
}

export async function revokeAllAccessTokensForUser(userId) {
  if (!userId) return;
  // Sadece en uzun erişim tokenı ömrü boyunca saklanır; sonrasında eski
  // token kalmamış olur, kalıcı veri tutmaya gerek yoktur.
  await redisClient.set(userRevokedAfterKey(userId), String(Date.now()), {
    EX: ACCESS_TTL_SECONDS,
  });
}

export async function isAccessTokenRevoked(payload) {
  // jti/issuedAt olmayan eski tokenlar kullanıcıyı açık bırakmamak için
  // bu sürüme geçişte kabul edilmez; zaten en fazla 15 dakika ömürleri vardı.
  if (!payload?.jti || !payload?.sub || !Number.isFinite(payload.issuedAt)) return true;

  const [singleToken, userRevokedAfter] = await Promise.all([
    redisClient.get(revokedKey(payload.jti)),
    redisClient.get(userRevokedAfterKey(payload.sub)),
  ]);
  if (singleToken === "1") return true;

  return Number(userRevokedAfter ?? 0) >= payload.issuedAt;
}
