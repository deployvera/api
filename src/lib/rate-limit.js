import redisClient from "../config/redis.js";
import crypto from "crypto";
import { hitWindow } from "./rate-limit-window.js";

/*
 * Redis kısa süreliğine erişilemezse korumayı tamamen kaldırmak yerine süreç
 * içindeki bu sınırlı yedeğe düşeriz. Anahtarlar hash'li tutulur; e-posta/IP
 * gibi tanımlayıcılar bellekte açık metin kalmaz. Bu yedek çoklu API
 * replikalarında küresel sayaç değildir, fakat eski "fail-open" davranışının
 * aksine her replika saldırıyı kendi başına sınırlar.
 */
const fallbackBuckets = new Map();
const MAX_FALLBACK_BUCKETS = 20_000;

function fallbackKey(name, identifier) {
  return crypto.createHash("sha256").update(`${name}:${identifier}`).digest("hex");
}

function fallbackHit(name, identifier, windowSeconds) {
  const now = Date.now();
  const key = fallbackKey(name, identifier);
  const current = fallbackBuckets.get(key);
  const expiresAt = current && current.expiresAt > now
    ? current.expiresAt
    : now + windowSeconds * 1000;
  const hits = current && current.expiresAt > now ? current.hits + 1 : 1;

  if (fallbackBuckets.size >= MAX_FALLBACK_BUCKETS && !fallbackBuckets.has(key)) {
    for (const [candidate, bucket] of fallbackBuckets) {
      if (bucket.expiresAt <= now) fallbackBuckets.delete(candidate);
      if (fallbackBuckets.size < MAX_FALLBACK_BUCKETS) break;
    }
  }

  // Bellek sınırı hâlâ doluysa yeni anahtarı kabul etmeyerek güvenli tarafta kal.
  if (fallbackBuckets.size >= MAX_FALLBACK_BUCKETS && !fallbackBuckets.has(key)) {
    return { hits: Number.POSITIVE_INFINITY, ttl: windowSeconds };
  }

  fallbackBuckets.set(key, { hits, expiresAt });
  return { hits, ttl: Math.max(1, Math.ceil((expiresAt - now) / 1000)) };
}

/**
 * Redis tabanlı basit hız sınırı.
 *
 * Kayan pencere değil, sabit pencere: anahtar ilk istekte açılır ve
 * `windowSeconds` sonra düşer. Parola deneme saldırısını yavaşlatmak için
 * yeterli; hassas oran ölçümü gerekmiyor.
 *
 * Redis erişilemezse süreç içi sınırlayıcı devreye girer. Böylece Redis
 * arızası girişleri tamamen kapatmaz ama kaba kuvvet korumasını da kaldırmaz.
 */
export function rateLimit({ name, max, windowSeconds, keyFrom }) {
  return async (req, res, next) => {
    const identifier = String(keyFrom(req) ?? "unknown");
    const limit = typeof max === "function" ? Number(max(req)) : Number(max);
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new TypeError(`Invalid rate limit for ${name}`);
    }
    const reject = (ttl) => {
      res.set("Retry-After", String(ttl > 0 ? ttl : windowSeconds));
      return res.status(429).json({
        status: "Too many requests",
        code: "RATE_LIMITED",
        retryAfterSeconds: ttl > 0 ? ttl : windowSeconds,
      });
    };

    try {
      const key = `rl:${name}:${fallbackKey(name, identifier)}`;
      // Sayaç, pencere süresi ve kalan TTL tek atomik Redis çağrısında gelir;
      // sınır aşıldıysa ayrıca TTL okumaya gerek kalmaz.
      const { hits, ttl } = await hitWindow(redisClient, key, windowSeconds);
      if (hits > limit) return reject(ttl);
    } catch (error) {
      console.warn(`[rate-limit] ${name} Redis yedeğine geçti: ${error.message}`);
      const fallback = fallbackHit(name, identifier, windowSeconds);
      if (fallback.hits > limit) return reject(fallback.ttl);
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

/** Account-wide keys deliberately do not contain the client IP. */
export const normalizedEmail = (req) =>
  String(req.body?.email || "").trim().toLowerCase() || "missing-email";

/** Opaque challenge/reset values are hashed again by rateLimit/fallbackKey. */
export const bodyToken = (field) => (req) =>
  String(req.body?.[field] || "missing-token");
