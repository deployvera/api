// Bağımlılık güvenlik kapısının saf mantığı (ağ/dosya yok; birim testli). CLI: audit-gate.mjs.
// Kural: üretim bağımlılıklarında KRİTİK veya YÜKSEK açık varsa engellenir; gözden geçirilmiş açıklar
// security/audit-allowlist.json'da gerekçe + bitiş tarihiyle bekleyebilir (aynı uyarı tekrar tekrar çıkmasın diye).
export const BLOCKING_SEVERITIES = Object.freeze(["critical", "high"]);
/** Bir izin kaydı en fazla bu kadar gün ileriye verilebilir; sonsuz susturma olmasın. */
export const ALLOWLIST_MAX_DAYS = 120;
const DAY_MS = 86_400_000;

const GHSA = /GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/i;
const advisoryId = (via) => (String(via.url ?? "").match(GHSA)?.[0] ?? String(via.source ?? via.title ?? "unknown")).toLowerCase();

/** `npm audit --json` çıktısından (via içindeki) benzersiz açık listesi. */
export function advisoriesFrom(audit) {
  const found = new Map();
  for (const [name, vuln] of Object.entries(audit?.vulnerabilities ?? {})) {
    for (const via of vuln.via ?? []) {
      if (!via || typeof via !== "object") continue;
      const pkg = via.name ?? name;
      const id = advisoryId(via);
      const key = `${id}|${pkg}`;
      if (found.has(key)) continue;
      found.set(key, { id, package: pkg, severity: String(via.severity ?? "info"), title: String(via.title ?? ""), url: via.url ?? "", range: via.range ?? "", direct: Boolean(vuln.isDirect) });
    }
  }
  return [...found.values()];
}

/** npm denetim sunucusuna ulaşılamadıysa (ağ/kayıt defteri hatası) çıktıda `metadata` olmaz. */
export const auditUnavailable = (audit) => !audit || typeof audit !== "object" || Boolean(audit.error) || !audit.metadata;

/** İzin listesi kayıtlarını doğrular: gerekçe, geçerli ve çok uzak olmayan bitiş tarihi şart. */
export function validateAllowlist(raw, today = new Date()) {
  const valid = [];
  const problems = [];
  for (const [i, entry] of (Array.isArray(raw?.entries) ? raw.entries : []).entries()) {
    const label = `entries[${i}]`;
    if (!entry || !GHSA.test(String(entry.advisory ?? ""))) { problems.push(`${label}: "advisory" GHSA-xxxx-xxxx-xxxx olmalı`); continue; }
    if (!String(entry.reason ?? "").trim()) { problems.push(`${label} (${entry.advisory}): "reason" boş`); continue; }
    const expires = Date.parse(`${entry.expires}T23:59:59Z`);
    if (!Number.isFinite(expires)) { problems.push(`${label} (${entry.advisory}): "expires" YYYY-AA-GG olmalı`); continue; }
    if (expires - today.getTime() > ALLOWLIST_MAX_DAYS * DAY_MS) { problems.push(`${label} (${entry.advisory}): bitiş tarihi en fazla ${ALLOWLIST_MAX_DAYS} gün ileride olabilir`); continue; }
    valid.push({ advisory: String(entry.advisory).toLowerCase(), reason: String(entry.reason).trim(), expires: String(entry.expires), expired: expires < today.getTime() });
  }
  return { valid, problems };
}

/**
 * Karar: engelleyen (izinsiz kritik/yüksek), izinle geçen, süresi dolmuş izne takılan ve bilgi amaçlı (orta/düşük) açıklar.
 * Süresi dolmuş izin artık koruma sağlamaz: açık yeniden engeller.
 */
export function evaluate(audit, allowlistRaw, today = new Date()) {
  const { valid, problems } = validateAllowlist(allowlistRaw, today);
  const blocking = [], allowed = [], informational = [];
  for (const adv of advisoriesFrom(audit)) {
    if (!BLOCKING_SEVERITIES.includes(adv.severity)) { informational.push(adv); continue; }
    const entry = valid.find((e) => e.advisory === adv.id);
    if (entry && !entry.expired) allowed.push({ ...adv, reason: entry.reason, expires: entry.expires });
    else blocking.push({ ...adv, expiredAllowance: Boolean(entry?.expired) });
  }
  return { blocking, allowed, informational, allowlistProblems: problems };
}
