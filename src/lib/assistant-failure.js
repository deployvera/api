import { buildFailureDiagnosis } from "./build-failure-diagnosis.js";

/**
 * Başarısız derlemenin NEDENİ: yalnız sabit bir kod döner, günlük metni asla.
 * Neden sunucuda günlükten hesaplanır; `allowLogs=false` jetonlar da kodu görür.
 */

/** En son bu kadar başarısız derleme için günlük okunur; daha eskiler hesaplanmaz. */
export const MAX_FAILURE_LOOKUPS = 3;

const FAILED_STATUSES = new Set(["failed", "error"]);
export const isFailedBuild = (build) => FAILED_STATUSES.has(String(build?.status ?? "").toLowerCase());

/** Müşterinin hatası olmayan, platform tarafı arızaları (müşteriye suç olarak sunulmamalı). */
const PLATFORM_PATTERNS = [
  /cgroup-parent[^\n]*valid slice/i,
  /Found orphan containers[\s\S]*?Failed to start container/i,
  /\bDecryptException\b/,
];

export function platformSideFailure(raw) {
  const text = Array.isArray(raw)
    ? raw.map((entry) => entry?.output || "").join("\n")
    : String(raw ?? "");
  return PLATFORM_PATTERNS.some((pattern) => pattern.test(text));
}

export const failureNotComputed = () => ({ reason: "unknown", confidence: "not_computed", side: "user" });

/** Ham günlükten `{ reason, confidence, side }`; tanı kodlarının anlamı değişmez. */
export function assistantFailure(raw) {
  const diagnosis = buildFailureDiagnosis(raw);
  return {
    reason: diagnosis.code,
    confidence: diagnosis.confidence,
    side: platformSideFailure(raw) ? "platform" : "user",
  };
}
