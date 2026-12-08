import redisClient from "../config/redis.js";
import crypto from "crypto";
import { hitWindow } from "./rate-limit-window.js";
import { reportAuthFailure } from "./glitchtip/report.js";

/*
 * Redis kısa süreliğine erişilemezse korumayı tamamen kaldırmak yerine süreç
 * içindeki bu sınırlı yedeğe düşeriz. Anahtarlar hash'li tutulur; e-posta/IP
 * gibi tanımlayıcılar bellekte açık metin kalmaz. Bu yedek çoklu API
 * replikalarında küresel sayaç değildir, fakat eski "fail-open" davranışının
 * aksine her replika saldırıyı kendi başına sınırlar.
 */
const AUTH_LIMITER_RE = /^(login|otp-verify|mfa|reset|resend)/;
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
      // Kimlik ucu sınırları GlitchTip'e yan kanal olay olarak bildirilir; yanıt değişmez, hata fırlatmaz.
      if (AUTH_LIMITER_RE.test(name)) {
        reportAuthFailure({ kind: "rate_limited", outcome: name, account: identifier, ip: clientIp(req), userAgent: req.headers?.["user-agent"] });
      }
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

const CF_IPV4_CIDRS = [
  [0xad_f5_30_00, 0xff_ff_f0_00], // 173.245.48.0/20
  [0x67_15_f4_00, 0xff_ff_fc_00], // 103.21.244.0/22
  [0x67_16_c8_00, 0xff_ff_fc_00], // 103.22.200.0/22
  [0x67_1f_04_00, 0xff_ff_fc_00], // 103.31.4.0/22
  [0x8d_65_40_00, 0xff_ff_c0_00], // 141.101.64.0/18
  [0x6c_a2_c0_00, 0xff_ff_c0_00], // 108.162.192.0/18
  [0xbe_5d_f0_00, 0xff_ff_f0_00], // 190.93.240.0/20
  [0xbc_72_60_00, 0xff_ff_f0_00], // 188.114.96.0/20
  [0xc5_ea_f0_00, 0xff_ff_fc_00], // 197.234.240.0/22
  [0xc6_29_80_00, 0xff_ff_80_00], // 198.41.128.0/17
  [0xa2_9e_00_00, 0xff_fe_00_00], // 162.158.0.0/15
  [0x68_10_00_00, 0xff_f8_00_00], // 104.16.0.0/13 (104.16.0.0 - 104.23.255.255)
  [0x68_18_00_00, 0xff_fc_00_00], // 104.24.0.0/14 (104.24.0.0 - 104.27.255.255)
  [0xac_40_00_00, 0xff_f8_00_00], // 172.64.0.0/13
  [0x83_00_48_00, 0xff_ff_fc_00], // 131.0.72.0/22
];

function cleanIpLiteral(raw) {
  let ip = String(raw ?? "").trim();
  if (!ip) return "";
  if (ip.includes(",")) ip = ip.split(",")[0].trim();
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  return /^[0-9a-fA-F:.]{2,80}$/.test(ip) ? ip : "";
}

function ipv4ToUint32(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    acc = ((acc << 8) | n) >>> 0;
  }
  return acc >>> 0;
}

function isInternalProxyIp(raw) {
  const ip = cleanIpLiteral(raw);
  if (!ip) return false;
  if (ip === "127.0.0.1" || ip === "::1" || ip === "0.0.0.0") return true;
  if (/^(127\.|10\.|192\.168\.|0\.)/.test(ip)) return true;
  const m172 = /^172\.(\d+)\./.exec(ip);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  const m100 = /^100\.(\d+)\./.exec(ip);
  if (m100 && Number(m100[1]) >= 64 && Number(m100[1]) <= 127) return true;
  return /^(fe80:|fc00:|fd00:)/i.test(ip);
}

export function isCloudflareProxyIp(raw) {
  const ip = cleanIpLiteral(raw);
  if (!ip) return false;
  const v4 = ipv4ToUint32(ip);
  if (v4 !== null) {
    return CF_IPV4_CIDRS.some(([net, mask]) => ((v4 & mask) >>> 0) === (net >>> 0));
  }
  return /^(2400:cb00:|2606:4700:|2803:f800:|2405:b500:|2405:8100:|2a06:98c[0-7]:|2c0f:f248:)/i.test(ip);
}

/**
 * Gerçek istemci IP'sini güvenli biçimde çözer:
 * 1) İstek yerel vekilden (Traefik / HAProxy) geliyorsa X-Forwarded-For zincirinde iç Docker
 *    halkalarını sağdan sola soyarak dış kenar IP'sini bulur.
 * 2) Dış kenar IP'si resmi bir Cloudflare reverse-proxy aralığındaysa (veya TRUST_CLOUDFLARE_HEADERS=true ise)
 *    CF-Connecting-IP / True-Client-IP başlığındaki gerçek ziyaretçi IP'sini döndürür.
 *    Doğrudan bağlantılarda sahte CF-Connecting-IP başlığına asla güvenilmez.
 */
export function clientIp(req) {
  if (!req) return "unknown";
  const socketIp = cleanIpLiteral(req.socket?.remoteAddress);
  const expressIp = cleanIpLiteral(req.ip);
  const headers = req.headers || {};
  const trustedLocalHop = isInternalProxyIp(socketIp) || isInternalProxyIp(expressIp) || Boolean(req.app?.get?.("trust proxy"));

  let edgeIp = expressIp || socketIp;
  if (trustedLocalHop) {
    const xffRaw = typeof headers["x-forwarded-for"] === "string" ? headers["x-forwarded-for"] : "";
    if (xffRaw) {
      const chain = xffRaw.split(",").map((part) => cleanIpLiteral(part)).filter(Boolean);
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        if (!isInternalProxyIp(chain[i])) {
          edgeIp = chain[i];
          break;
        }
      }
    } else if (isInternalProxyIp(edgeIp) && typeof headers["x-real-ip"] === "string") {
      const xReal = cleanIpLiteral(headers["x-real-ip"]);
      if (xReal && !isInternalProxyIp(xReal)) edgeIp = xReal;
    }

    const trustCf = isCloudflareProxyIp(edgeIp) || process.env.TRUST_CLOUDFLARE_HEADERS === "true";
    if (trustCf) {
      const cfIp = cleanIpLiteral(headers["cf-connecting-ip"] || headers["true-client-ip"]);
      if (cfIp && !isInternalProxyIp(cfIp)) return cfIp;
      if (xffRaw) {
        const chain = xffRaw.split(",").map((part) => cleanIpLiteral(part)).filter(Boolean);
        for (let i = chain.length - 1; i >= 0; i -= 1) {
          if (!isInternalProxyIp(chain[i]) && !isCloudflareProxyIp(chain[i])) {
            return chain[i];
          }
        }
      }
    }
  }

  return edgeIp || expressIp || socketIp || "unknown";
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
