/**
 * Motor yönetim arayüzü: POST /internal/engine/traffic — Coolify uuid başına uç trafiği özeti.
 * Kapı (404/hız sınırı/belirteç) owners ucuyla aynıdır (engineGate). Saf biçimlendirme burada; sorgu enjekte edilir.
 * IP/şehir/ISS asla dönmez; yalnız sayılar ve ülke kodu.
 */
import { engineGate, parseUuids } from "./engine-owner-lookup.js";

export const ALLOWED_DAYS = [1, 7, 30];
// Bütün ülke kodları sığar; sınır yalnız bozuk bir satırın yanıtı şişirmesine karşı.
const MAX_COUNTRIES = 250;

/** days yoksa 1; 1|7|30 dışı (ya da tam sayı olmayan) null. */
export function parseDays(value) {
  if (value === undefined) return 1;
  return Number.isInteger(value) && ALLOWED_DAYS.includes(value) ? value : null;
}

const num = (value) => Number(value ?? 0);
const topCountries = (list, max) => (Array.isArray(list) ? list : [])
  .map((c) => ({ code: String(c?.code || "??").slice(0, 8), requests: num(c?.requests) }))
  .sort((a, b) => b.requests - a.requests || a.code.localeCompare(b.code))
  .slice(0, max);

/** rows: engine_traffic_summary çıktısı. Trafiği olmayan uuid yanıta girmez. */
export function shapeTraffic(rows, days) {
  const traffic = {};
  let totals = { requests: 0, unique_ips: 0, countries: [] };
  for (const row of rows) {
    if (row?.scope === "total") {
      totals = { requests: num(row.requests), unique_ips: num(row.unique_ips), countries: topCountries(row.countries, MAX_COUNTRIES) };
      continue;
    }
    if (!row?.app_uuid || num(row.requests) <= 0) continue;
    const requests = num(row.requests);
    traffic[row.app_uuid] = {
      requests, s2xx: num(row.s2xx), s3xx: num(row.s3xx), s4xx: num(row.s4xx), s5xx: num(row.s5xx),
      avg_ms: Math.round(num(row.duration_ms) / requests),
      unique_ips: num(row.unique_ips),
      last_request_at: row.last_at ? new Date(row.last_at).toISOString() : null,
      countries: topCountries(row.countries, MAX_COUNTRIES),
    };
  }
  return { days, traffic, totals };
}

export function createEngineTrafficMiddlewares({ query, rateLimiter, json, getToken, log = console }) {
  return engineGate({ rateLimiter, json, getToken }, async (req, res) => {
    const uuids = parseUuids(req.body);
    const days = parseDays(req.body?.days);
    if (!uuids || days === null) return res.status(400).json({ status: "Invalid request", code: "INVALID_REQUEST" });
    try {
      const result = shapeTraffic(await query(uuids, days), days);
      log.info?.(`[engine-traffic] istenen=${uuids.length} gun=${days} trafikli=${Object.keys(result.traffic).length}`);
      return res.json(result);
    } catch (error) {
      log.warn?.(`[engine-traffic] sorgu başarısız: ${error.code ?? error.message}`);
      return res.status(500).json({ status: "Lookup failed", code: "LOOKUP_FAILED" });
    }
  });
}
