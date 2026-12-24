import { MAX_KEY_DEPENDENCIES, isSafePackageName } from "./image-scan-report.js";
import { PLATFORM_LAYER_NOTE } from "./image-scan-view.js";
import { parseBuildLogParams } from "./build-log-params.js";

/**
 * Asistan için proje yığını (stack) ve güvenlik özeti: yalnız türetilmiş,
 * uzunluğu sınırlı alanlar. Ham günlük ve ham tarama raporu buraya girmez.
 */

export const MAX_SECURITY_FINDINGS = 10;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+~:-]*$/;
const NODE_VERSION = /^\d{1,3}(?:\.\d{1,3}){0,2}$/;
const CVE_ID = /^(?:CVE-\d{4}-\d{4,}|GHSA-[a-z0-9-]{14}|[A-Z]{2,6}-\d{4}-\d+)$/i;
const SEVERITIES = new Set(["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"]);
const BUILD_SUCCESS = new Set(["finished", "success", "succeeded"]);

const label = (value) => (typeof value === "string" && LABEL.test(value) ? value : null);
const version = (value, max) => (typeof value === "string" && value.length <= max && VERSION.test(value) ? value : null);
const count = (value) => (Number.isInteger(value) && value >= 0 ? value : 0);
const iso = (value) => {
  const time = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};

/** Profil (snake_case: tarama profili ya da günlük ayrıştırıcı çıktısı) → yanıt biçimi; boşsa null. */
export function toStack(profile, source) {
  if (!profile || typeof profile !== "object") return null;
  const seen = new Set();
  const keyDependencies = [];
  for (const entry of Array.isArray(profile.key_dependencies) ? profile.key_dependencies : []) {
    const name = typeof entry?.name === "string" ? entry.name.toLowerCase() : "";
    const pinned = version(entry?.version, 40);
    if (!pinned || seen.has(name) || !isSafePackageName(name)) continue;
    seen.add(name);
    keyDependencies.push({ name, version: pinned });
    if (keyDependencies.length >= MAX_KEY_DEPENDENCIES) break;
  }
  const nodeVersion = typeof profile.node_version === "string" && NODE_VERSION.test(profile.node_version) ? profile.node_version : null;
  const stack = {
    projectType: label(profile.project_type),
    language: label(profile.language),
    framework: label(profile.framework),
    frameworkVersion: version(profile.framework_version, 40),
    packageManager: label(profile.package_manager),
    nodeVersion,
    keyDependencies,
    source,
  };
  const empty = !keyDependencies.length && ["projectType", "language", "framework", "frameworkVersion", "packageManager", "nodeVersion"].every((key) => stack[key] === null);
  return empty ? null : stack;
}

/**
 * Önce son görüntü taramasının profili; yoksa/boşsa son başarılı (yoksa son)
 * derlemenin günlüğünden sunucuda türetilir. Günlük okunamazsa null (en iyi çaba).
 */
export async function resolveStack(data, userId, project, { logger = console } = {}) {
  const scan = await data.latestScan(userId, project.id);
  const fromScan = toStack(scan?.profile, "image_scan");
  if (fromScan) return fromScan;
  try {
    const builds = await data.listBuilds(userId, project.id, 20);
    const list = Array.isArray(builds) ? builds : [];
    const target = list.find((build) => BUILD_SUCCESS.has(String(build?.status ?? "").toLowerCase())) ?? list[0];
    if (!target) return null;
    const full = await data.getBuild(userId, project.id, String(target.id));
    const log = Array.isArray(full?.log) ? full.log.map((entry) => entry?.output || "").join("\n") : full?.log;
    if (typeof log !== "string" || !log) return null;
    return toStack(parseBuildLogParams(log, { excluded: [project.name] }), "build_log");
  } catch (error) {
    logger.error(`[assistant] stack türetilemedi: ${error?.name ?? "Error"} ${error?.code ?? ""}`.trim());
    return null;
  }
}

function toFinding(raw) {
  if (!raw || typeof raw !== "object") return null;
  const cve = typeof raw.cve === "string" && raw.cve.length <= 40 && CVE_ID.test(raw.cve) ? raw.cve : null;
  const severity = String(raw.severity ?? "").toUpperCase();
  if (!cve || !SEVERITIES.has(severity)) return null;
  return {
    package: typeof raw.pkg === "string" && isSafePackageName(raw.pkg) ? raw.pkg : null,
    installed: version(raw.installed, 60),
    fixed: version(raw.fixed, 60),
    severity,
    cve,
  };
}

/** deployment_image_scans satırı (ya da yok) → güvenlik özeti. */
export function toSecurity(row) {
  if (!row) return { scannedAt: null };
  return {
    scannedAt: iso(row.scanned_at),
    counts: {
      critical: count(row.critical_count), high: count(row.high_count), medium: count(row.medium_count),
      low: count(row.low_count), unknown: count(row.unknown_count),
    },
    fixableCount: count(row.fixable_count),
    topFindings: (Array.isArray(row.top_findings) ? row.top_findings : [])
      .slice(0, MAX_SECURITY_FINDINGS).map(toFinding).filter(Boolean),
    // Nixpacks platform tabanı: bulgu/sayı yok, yalnız tarafsız not (kural: docs/ops/image-vuln-scan.md).
    ...(row.base_kind === "nixpacks" ? { platformLayer: { managed: true, note: PLATFORM_LAYER_NOTE } } : {}),
  };
}
