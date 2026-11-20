import sql from "../config/db.js";
import { clientIp } from "./rate-limit.js";

const requestIp = (req) => clientIp(req);

const GEO_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_MEM_CACHE = 5000;
const LOOKUP_TIMEOUT_MS = 1800;
const SKIP_TRAFFIC_PREFIXES = ["/api/health", "/health", "/api/admin", "/admin", "/metrics", "/favicon.ico"];

const memoryCache = new Map();
let backfillInFlight = null;

/**
 * IPv4/IPv6 adresini normalize eder (`::ffff:1.2.3.4` -> `1.2.3.4`).
 */
export function normalizeIp(raw) {
  let ip = String(raw ?? "").trim();
  if (!ip) return "";
  if (ip.includes(",")) ip = ip.split(",")[0].trim();
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  return ip.slice(0, 80);
}

/** Yönlendirilebilir genel (public) IP mi? İç/Tailscale/loopback adresleri dışlar. */
export function isPublicIp(raw) {
  const ip = normalizeIp(raw);
  if (!ip || ip === "unknown" || ip === "::1") return false;
  if (/^(127\.|10\.|192\.168\.|0\.)/.test(ip)) return false;
  const m172 = /^172\.(\d+)\./.exec(ip);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return false;
  const m100 = /^100\.(\d+)\./.exec(ip);
  if (m100 && Number(m100[1]) >= 64 && Number(m100[1]) <= 127) return false;
  if (/^(fe80:|fc00:|fd00:)/i.test(ip)) return false;
  return /^[\da-f:.]+$/i.test(ip);
}

/** Cloudflare veya Vercel vekil başlıklarından hazır ülke/şehir bilgisi okur. */
export function extractHeaderGeo(headers = {}) {
  const get = (name) => {
    const val = headers[name] ?? headers[name.toLowerCase()];
    return typeof val === "string" ? val.trim() : "";
  };
  const countryCodeRaw = get("cf-ipcountry") || get("x-vercel-ip-country") || "";
  const countryCode = /^[A-Z]{2}$/i.test(countryCodeRaw) && !["XX", "T1"].includes(countryCodeRaw.toUpperCase())
    ? countryCodeRaw.toUpperCase()
    : null;
  const rawCity = get("cf-ipcity") || get("x-vercel-ip-city") || "";
  let city = null;
  if (rawCity) {
    try { city = decodeURIComponent(rawCity).slice(0, 120); } catch { city = rawCity.slice(0, 120); }
  }
  const region = (get("cf-region") || get("x-vercel-ip-country-region") || "").slice(0, 120) || null;
  return { countryCode, countryName: null, region, city, isp: null, org: null, timezone: null };
}

/** Gelen istekten veya gövdeden harici yönlendiren alan adını (referrer host) çıkarır. */
export function extractReferrerHost(req) {
  const bodyRef = typeof req?.body?.referrerHost === "string" ? req.body.referrerHost.trim() : "";
  const rawRef = bodyRef || req?.get?.("referer") || req?.headers?.referer || "";
  if (!rawRef) return null;
  try {
    const candidate = rawRef.includes("://") ? new URL(rawRef).hostname : rawRef;
    const host = candidate.toLowerCase().replace(/^www\./, "").replace(/[^a-z0-9.-]/g, "");
    if (!host || host === "deployvera.com" || host.endsWith(".deployvera.com")) return null;
    return host.slice(0, 200);
  } catch {
    return null;
  }
}

function getMemGeo(ip) {
  const entry = memoryCache.get(ip);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    memoryCache.delete(ip);
    return null;
  }
  return entry.value;
}

function setMemGeo(ip, value) {
  if (memoryCache.size >= MAX_MEM_CACHE) {
    const oldest = memoryCache.keys().next().value;
    if (oldest) memoryCache.delete(oldest);
  }
  memoryCache.set(ip, { expiresAt: Date.now() + GEO_CACHE_TTL_MS, value });
}

/**
 * Genel bir IP adresinin ülke/şehir/ISP bilgisini önbellekten veya ipwho.is üzerinden çözer.
 * Harici çağrı başarısız olsa bile asla hata fırlatmaz (kayıt/girişi engellemez).
 */
export async function lookupIpGeo(rawIp, { fetchImpl = fetch, db = sql, persist = true } = {}) {
  const ip = normalizeIp(rawIp);
  if (!isPublicIp(ip)) return null;

  const mem = getMemGeo(ip);
  if (mem) return mem;

  if (db) {
    try {
      const [row] = await db`
        SELECT country_code, country_name, region, city, isp, org, timezone
        FROM geo_lookup_ip_cache(${ip})
      `;
      if (row) {
        const fromDb = {
          countryCode: row.country_code || null,
          countryName: row.country_name || null,
          region: row.region || null,
          city: row.city || null,
          isp: row.isp || null,
          org: row.org || null,
          timezone: row.timezone || null,
        };
        setMemGeo(ip, fromDb);
        return fromDb;
      }
    } catch {
      // Önbellek okuması kritik değildir.
    }
  }


    }
  }
}

/** Kayıt anında IP, konum, User-Agent ve yönlendiren alan adını asenkron olarak işler. */
export async function recordUserSignupGeo(userId, req, { db = sql, fetchImpl = fetch } = {}) {
  try {
    const ip = normalizeIp(requestIp(req)) || "unknown";
    const ua = String(req?.get?.("user-agent") || req?.headers?.["user-agent"] || "").slice(0, 500) || null;
    const refHost = extractReferrerHost(req);
    const headerGeo = extractHeaderGeo(req?.headers);
    const geo = isPublicIp(ip) ? (await lookupIpGeo(ip, { db, fetchImpl })) : null;

    await db`
      SELECT geo_record_user_signup(
        ${userId}::uuid,
        ${ip},
        ${ua},
        ${geo?.countryCode || headerGeo.countryCode || null},
        ${geo?.countryName || headerGeo.countryName || null},
        ${geo?.region || headerGeo.region || null},
        ${geo?.city || headerGeo.city || null},
        ${refHost}
      )
    `;
  } catch {
    // Coğrafi telemetri kayıt akışını asla aksatmaz.
  }
}

/** Önceden kayıt olmuş kullanıcı/giriş/trafik IP'lerini küçük partiler hâlinde arka planda çözer. */
  if (backfillInFlight) return backfillInFlight;
  backfillInFlight = (async () => {
    try {
      const rows = await db`SELECT ip FROM geo_list_unresolved_ips(${limit})`;
      }
    } catch {
      // Sessiz geç.
    } finally {
      backfillInFlight = null;
    }
  })();
  return backfillInFlight;
}

/** Anlamlı API isteklerini yanıtı geciktirmeden coğrafi trafik günlüğüne yazar. */
export function trafficTelemetryMiddleware({ db = sql } = {}) {
  return (req, res, next) => {
    if (req.method === "OPTIONS") return next();
    const path = String(req.originalUrl || req.path || "").split("?")[0];
    if (SKIP_TRAFFIC_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) {
      return next();
    }
    res.on("finish", () => {
      const ip = normalizeIp(requestIp(req));
      if (!ip || ip === "unknown" || ip === "127.0.0.1" || ip === "::1") return;
      const headerGeo = extractHeaderGeo(req.headers);
      const cachedGeo = getMemGeo(ip);
      const userId = req.user?.id || null;
      const refHost = extractReferrerHost(req);
      const ua = String(req.get?.("user-agent") || "").slice(0, 300) || null;

      void db`
        SELECT geo_record_traffic_hit(
          ${ip},
          ${req.method},
          ${path},
          ${res.statusCode}::smallint,
          ${userId}::uuid,
          ${cachedGeo?.countryCode || headerGeo.countryCode || null},
          ${cachedGeo?.countryName || headerGeo.countryName || null},
          ${cachedGeo?.region || headerGeo.region || null},
          ${cachedGeo?.city || headerGeo.city || null},
          ${cachedGeo?.isp || null},
          ${refHost},
          ${ua}
        )
      `.catch(() => {});

      if (!cachedGeo && isPublicIp(ip) && !headerGeo.countryCode) {
        void lookupIpGeo(ip, { db, persist: true });
      }
    });
    return next();
  };
}
