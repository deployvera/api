import sql from "../config/db.js";
import { clientIp } from "./rate-limit.js";

const requestIp = (req) => clientIp(req);

const GEO_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_MEM_CACHE = 5000;
const LOOKUP_TIMEOUT_MS = 1800;
const SKIP_TRAFFIC_PREFIXES = ["/api/health", "/health", "/api/admin", "/admin", "/metrics", "/favicon.ico"];

const memoryCache = new Map();
let backfillInFlight = null;
// geo_list_unresolved_ips() birçok tabloyu (geo_traffic_log dahil) baştan sona tarar; yönetici sayfaları
// her açılışta tetiklediği için üretimde binlerce tam tarama oluşuyordu. Arka plan işi en sık dakikada bir çalışır.
const BACKFILL_MIN_INTERVAL_MS = 60_000;
let lastBackfillAt = null;
export function resetBackfillThrottleForTests() { lastBackfillAt = null; backfillInFlight = null; }
let ipWhoBlockedUntil = 0;

function parseIpWho(data) {
  if (!data || data.success === false) return null;
  return {
    countryCode: typeof data.country_code === "string" && data.country_code ? data.country_code.toUpperCase().slice(0, 8) : null,
    countryName: typeof data.country === "string" && data.country ? data.country.slice(0, 120) : null,
    region: typeof data.region === "string" && data.region ? data.region.slice(0, 120) : null,
    city: typeof data.city === "string" && data.city ? data.city.slice(0, 120) : null,
    isp: typeof data.connection?.isp === "string" && data.connection.isp ? data.connection.isp.slice(0, 160) : null,
    org: typeof data.connection?.org === "string" && data.connection.org ? data.connection.org.slice(0, 160) : null,
    timezone: typeof data.timezone?.id === "string" && data.timezone.id ? data.timezone.id.slice(0, 80) : null,
  };
}

function parseIpApi(data) {
  if (!data || data.status !== "success") return null;
  return {
    countryCode: typeof data.countryCode === "string" && data.countryCode ? data.countryCode.toUpperCase().slice(0, 8) : null,
    countryName: typeof data.country === "string" && data.country ? data.country.slice(0, 120) : null,
    region: typeof data.regionName === "string" && data.regionName ? data.regionName.slice(0, 120) : null,
    city: typeof data.city === "string" && data.city ? data.city.slice(0, 120) : null,
    isp: typeof data.isp === "string" && data.isp ? data.isp.slice(0, 160) : null,
    org: typeof data.org === "string" && data.org ? data.org.slice(0, 160) : null,
    timezone: typeof data.timezone === "string" && data.timezone ? data.timezone.slice(0, 80) : null,
  };
}

async function persistGeoCache(db, ip, resolved) {
  if (!db || !resolved || (!resolved.countryCode && !resolved.city)) return;
  await db`
    SELECT geo_upsert_ip_cache(
      ${ip}, ${resolved.countryCode}, ${resolved.countryName},
      ${resolved.region}, ${resolved.city}, ${resolved.isp}, ${resolved.org}, ${resolved.timezone}
    )
  `.catch(() => {});
}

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

  const tryIpWho = async () => {
    if (Date.now() < ipWhoBlockedUntil) return null;
    try {
      const response = await fetchImpl(`https://ipwho.is/${encodeURIComponent(ip)}`, {
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
        headers: { Accept: "application/json", "User-Agent": "deployvera-geo/1.0" },
      });
      if (response.status === 429 || response.status === 403) {
        ipWhoBlockedUntil = Date.now() + 30 * 60 * 1000;
        return null;
      }
      if (!response.ok) return null;
      const data = await response.json();
      if (data?.success === false && /rate limit|limit/i.test(String(data?.message || ""))) {
        ipWhoBlockedUntil = Date.now() + 30 * 60 * 1000;
        return null;
      }
      return parseIpWho(data);
    } catch {
      return null;
    }
  };

  const tryIpApi = async () => {
    try {
      const response = await fetchImpl(
        `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,countryCode,regionName,city,isp,org,timezone`,
        {
          signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
          headers: { Accept: "application/json", "User-Agent": "deployvera-geo/1.0" },
        },
      );
      if (!response.ok) return null;
      return parseIpApi(await response.json());
    } catch {
      return null;
    }
  };

  const resolved = (await tryIpWho()) || (await tryIpApi());
  if (!resolved) return null;

  setMemGeo(ip, resolved);
  if (persist && db) {
    await persistGeoCache(db, ip, resolved);
  }
  return resolved;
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
export function backfillMissingIpGeo({ limit = 20, db = sql, fetchImpl = fetch, now = Date.now, minIntervalMs = BACKFILL_MIN_INTERVAL_MS } = {}) {
  if (backfillInFlight) return backfillInFlight;
  const startedAt = now();
  if (lastBackfillAt !== null && startedAt - lastBackfillAt < minIntervalMs) return Promise.resolve();
  lastBackfillAt = startedAt;
  backfillInFlight = (async () => {
    try {
      const rows = await db`SELECT ip FROM geo_list_unresolved_ips(${limit})`;
      const targets = rows.map((r) => normalizeIp(r.ip)).filter((ip) => isPublicIp(ip));
      if (targets.length === 0) return;

      // Önce tek toplu ip-api.com/batch çağrısı (maks 100 IP) ile hızlı çözümle.
      const unresolved = new Set(targets);
      try {
        const res = await fetchImpl(
          "http://ip-api.com/batch?fields=query,status,country,countryCode,regionName,city,isp,org,timezone",
          {
            method: "POST",
            signal: AbortSignal.timeout(4000),
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify(targets.slice(0, 100)),
          },
        );
        if (res.ok) {
          const batch = await res.json();
          if (Array.isArray(batch)) {
            for (const item of batch) {
              const qIp = normalizeIp(item?.query);
              const parsed = parseIpApi(item);
              if (qIp && parsed) {
                setMemGeo(qIp, parsed);
                await persistGeoCache(db, qIp, parsed);
                unresolved.delete(qIp);
              }
            }
          }
        }
      } catch {
        // Tekli fallback aşağıda devam eder.
      }

      for (const ip of unresolved) {
        await lookupIpGeo(ip, { db, fetchImpl, persist: true });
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

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const LANG_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/i;

/** İşaret (beacon) metin alanı: yalnız dize, kontrol karakterleri atılır, kırpılır, uzunluk sınırlanır; boşsa null. */
export function cleanBeaconText(value, max) {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(CONTROL_CHARS, "").trim().slice(0, max);
  return cleaned || null;
}

/** Dil etiketi BCP-47 biçiminde olmalı (ör. tr, en-US); aksi hâlde null. */
export function cleanBeaconLang(value) {
  const lang = cleanBeaconText(value, 12);
  return lang && LANG_RE.test(lang) ? lang : null;
}

/** Yol "/" ile başlamalı; sorgu/parça atılır, kontrol karakterleri atılır, en çok 200 karakter. */
export function cleanBeaconPath(value) {
  if (typeof value !== "string") return "/";
  const path = value.replace(CONTROL_CHARS, "").split(/[?#]/)[0].trim();
  return path.startsWith("/") ? path.slice(0, 200) : "/";
}

/**
 * Kayıtsız veya kayıtlı ziyaretçinin sayfa görüntülemesini yazar (POST /measurement/visit).
 * Yerel/yönetim ziyaretlerinde yazmadan "skipped" döner; veritabanı hatalarını çağırana fırlatır.
 */
export async function recordVisitorPageView(req, { db = sql, fetchImpl = fetch } = {}) {
  const ip = normalizeIp(requestIp(req));
  if (!ip || ip === "unknown" || ip === "127.0.0.1" || ip === "::1") return "skipped";
  const body = req.body || {};
  const path = cleanBeaconPath(body.path);
  if (path.startsWith("/tiramisu")) return "skipped";

  const headerGeo = extractHeaderGeo(req.headers);
  const geo = isPublicIp(ip) ? await lookupIpGeo(ip, { db, fetchImpl }) : null;
  // extractReferrerHost gövdedeki referrerHost'u da biçim denetiminden geçirir (yalnız [a-z0-9.-]).
  const refHost = extractReferrerHost(req);
  const source = cleanBeaconText(body.source, 80);
  const medium = cleanBeaconText(body.medium, 80);
  const campaign = cleanBeaconText(body.campaign, 120);
  const lang = cleanBeaconLang(body.lang);
  const ua = String(req.get?.("user-agent") || "").slice(0, 300) || null;

  await db`
    SELECT geo_record_visitor_page_view(
      ${ip},
      ${path},
      ${null}::uuid,
      ${geo?.countryCode || headerGeo.countryCode || null},
      ${geo?.countryName || headerGeo.countryName || null},
      ${geo?.region || headerGeo.region || null},
      ${geo?.city || headerGeo.city || null},
      ${geo?.isp || null},
      ${lang},
      ${source},
      ${medium},
      ${campaign},
      ${refHost},
      ${ua}
    )
  `;
  return "recorded";
}
