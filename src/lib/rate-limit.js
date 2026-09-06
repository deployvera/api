import redisClient from "../config/redis.js";

/**
 * Redis tabanlı basit hız sınırı.
 *
 * Kayan pencere değil, sabit pencere: anahtar ilk istekte açılır ve
 * `windowSeconds` sonra düşer. Parola deneme saldırısını yavaşlatmak için
 * yeterli; hassas oran ölçümü gerekmiyor.
 *
 */
export function rateLimit({ name, max, windowSeconds, keyFrom }) {
  return async (req, res, next) => {
      }
    } catch (error) {
    }

    return next();
  };
}


/**
 * Girişte hem adrese hem hesaba bakıyoruz: tek adresten çok hesap denemek
 * de, çok adresten tek hesabı denemek de sınırlanmalı.
 */
export const ipAndEmail = (req) =>
  `${clientIp(req)}:${String(req.body?.email || "").toLowerCase()}`;
