import sql from "../config/db.js";
import { DISPOSABLE_DOMAINS } from "../config/disposable-domains.js";
import { MEASUREMENT_POLICY_VERSION } from "./measurement-consent.js";

/**
 * Büyüme raporu: bot filtreli ziyaretçi, kayıt kalitesi, dönüşüm, huni ve kaynak kırılımı.
 * Tanımlar ve sınırlar: docs/ANALYTICS_DEFINITIONS.md. Ham SQL: db/181_analytics_honest_metrics.sql.
 */
export const GROWTH_DAYS = Object.freeze([7, 14, 30, 90]);
/** Örneklem küçükse bant "yetersiz veri" olur (taban < MIN_BASE). */
export const MIN_BASE = 30;

/**
 * Referans bantları sektörde genel olarak anılan aralıklardır; kesin hedef değildir.
 * good: iyi sayılan alt sınır (%), mid: orta alt sınırı; altı zayıf.
 */
export const BENCHMARKS = Object.freeze({
  signups: Object.freeze({ good: 2, mid: 1, range: "2-5" }),
  activated: Object.freeze({ good: 30, mid: 15, range: "30+" }),
  paid: Object.freeze({ good: 2, mid: 1, range: "2-5" }),
});

export const FUNNEL_STEPS = Object.freeze([
  { key: "realVisitors", baseKey: null },
  { key: "signups", baseKey: "realVisitors" },
  { key: "quality", baseKey: "signups" },
  { key: "activated", baseKey: "quality" },
  { key: "limitOrDomain", baseKey: "activated" },
  { key: "paid", baseKey: "quality" },
]);

export const pct = (num, den) => (den > 0 ? Math.round((num / den) * 1000) / 10 : null);

export function bandFor(key, ratePct, base) {
  const b = BENCHMARKS[key];
  if (!b) return null;
  if (ratePct === null || base < MIN_BASE) return "insufficient";
  if (ratePct >= b.good) return "good";
  if (ratePct >= b.mid) return "mid";
  return "weak";
}

export function buildFunnel(counts) {
  return FUNNEL_STEPS.map(({ key, baseKey }) => {
    const count = Number(counts?.[key] ?? 0);
    const base = baseKey ? Number(counts?.[baseKey] ?? 0) : null;
    const ratePct = baseKey ? pct(count, base) : null;
    return {
      key, count, baseKey, ratePct,
      band: baseKey ? bandFor(key, ratePct, base) : null,
      benchmark: BENCHMARKS[key]?.range ?? null,
    };
  });
}

/** Ham ve bot filtreli dönüşüm: pay = pencerede açılan doğrulanmış kayıt; payda = IP. IP başına, tahmindir. */
export function buildConversion({ visitors, signups }) {
  const raw = Number(visitors?.rawUniqueIps ?? 0);
  const real = Number(visitors?.estimatedRealIps ?? 0);
  const verified = Number(signups?.verified ?? 0);
  const quality = Number(signups?.quality ?? 0);
  return {
    rawPct: pct(verified, raw),
    realPct: pct(verified, real),
    qualityPct: pct(quality, real),
  };
}

export function shapeGrowthReport(row) {
  const visitors = row.visitors ?? {};
  const signups = row.signups ?? {};
  const counts = row.funnelCounts ?? {};
  return {
    days: row.days,
    visitors,
    signups,
    conversion: buildConversion({ visitors, signups }),
    funnel: buildFunnel(counts),
    channels: row.channels ?? [],
    definitions: { minBase: MIN_BASE, benchmarks: BENCHMARKS },
  };
}

export async function growthReport(requestedDays, adminId) {
  const days = GROWTH_DAYS.includes(Number(requestedDays)) ? Number(requestedDays) : 30;
  const list = [...DISPOSABLE_DOMAINS];
  const [{ report }] = await sql`SELECT admin_growth_report(${adminId}, ${days}, ${sql.array(list, 1009)}::text[]) AS report`;
  return { generatedAt: new Date().toISOString(), ...shapeGrowthReport(report) };
}

/** Politika sürümü "measurement-YYYY-MM-DD" biçimindedir; tarih bölümü panelde "güncellendi" olarak gösterilir. */
export function policyUpdatedOn(version = MEASUREMENT_POLICY_VERSION) {
  const m = /(\d{4}-\d{2}-\d{2})$/.exec(String(version));
  return m ? m[1] : null;
}

export async function measurementStatus(adminId, { enabled }) {
  const [{ status }] = await sql`SELECT admin_measurement_status(${adminId}, ${MEASUREMENT_POLICY_VERSION}) AS status`;
  return { enabled: Boolean(enabled), policyUpdatedOn: policyUpdatedOn(), ...status };
}
