import redisClient from "../config/redis.js";
import { verifyToken } from "./session.js";

/*
 * Erişim jetonları normalde durum tutmaz; bu onları hızlı kılar fakat
 * çıkıştan sonra ömürlerinin sonuna kadar kullanılabilmeleri anlamına gelir.
 */
const revokedKey = (tokenId) => `auth:access-revoked:${tokenId}`;

export async function revokeAccessToken(rawToken) {
  const payload = verifyToken(rawToken);

    await redisClient.set(revokedKey(payload.jti), "1", { EX: remainingSeconds });
  }
  return payload;
}

}
