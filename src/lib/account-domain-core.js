import crypto from "node:crypto";
import dns from "node:dns/promises";
import { buildWildcardRecord, pointsTo } from "./custom-domains.js";

// DB'siz çekirdek: etiket kuralları, ad eşleştirme, kayıt üretimi, joker DNS
// denetimi ve otomatik atama sırası. Sözleşme: docs/CUSTOM_DOMAINS_DESIGN.md Part C.

export const ACCOUNT_DOMAIN_LIMIT = 10;
export const AUTO_ASSIGN_TIMEOUT_MS = 8000;
const LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export class AccountDomainError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Tek DNS etiketi; geçersizse ACCOUNT_SUBDOMAIN_INVALID. Küçük harfe çevrilmiş etiketi döndürür. */
export function validateSubdomainLabel(input) {
  const label = typeof input === "string" ? input.trim().toLowerCase() : "";
  if (!LABEL_PATTERN.test(label)) {
    throw new AccountDomainError(
      "ACCOUNT_SUBDOMAIN_INVALID",
      "Alt alan adı yalnızca harf, rakam ve tire içeren tek bir etiket olmalı",
    );
  }
  return label;
}

const RESERVED_BASE_LABELS = new Set(["www", "_deployvera"]);

/**
 * Taban alt alan adı (ör. "apps"): tek DNS etiketi ya da boş. Boş/null/undefined → null (doğrudan alan adı).
 * Geçersiz biçim ACCOUNT_BASE_LABEL_INVALID, ayrılmış ad ACCOUNT_BASE_LABEL_RESERVED.
 */
export function normalizeBaseLabel(input) {
  if (input === undefined || input === null) return null;
  if (typeof input !== "string") {
    throw new AccountDomainError("ACCOUNT_BASE_LABEL_INVALID", "Taban alt alan adı metin ya da boş olmalı");
  }
  const label = input.trim().toLowerCase();
  if (!label) return null;
  if (!LABEL_PATTERN.test(label)) {
    throw new AccountDomainError(
      "ACCOUNT_BASE_LABEL_INVALID",
      "Taban alt alan adı yalnızca harf, rakam ve tire içeren tek bir etiket olmalı",
    );
  }
  if (RESERVED_BASE_LABELS.has(label)) {
    throw new AccountDomainError("ACCOUNT_BASE_LABEL_RESERVED", "Bu taban alt alan adı kullanılamaz");
  }
  return label;
}

/** Projelerin yayınlandığı bölge ve joker kaydın sahibi: taban varsa "<taban>.<alan>", yoksa alan adı. */
export function accountDomainZone(domain, baseLabel) {
  return baseLabel ? `${baseLabel}.${domain}` : domain;
}

/** Proje adresi: <etiket>.<taban>.<alan> ya da <etiket>.<alan>. */
export function subdomainHost(label, domain, baseLabel) {
  return `${label}.${accountDomainZone(domain, baseLabel)}`;
}

/** Proje adından varsayılan etiket (buildSlug tabanı; rastgele son ek yok). Boşsa "app". */
export function defaultSubdomainLabel(name) {
  const base = String(name || "app")
    .toLowerCase()
    .replace(/ı/g, "i")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/g, "");
  return base || "app";
}

/**
 * Varsayılan etiketin kaynağı. Yeni projelerin adı `buildSlug` çıktısıdır
 * (`musteri1-a3f9c2`) ve yönetilen adresin ilk etiketiyle aynıdır; bu durumda
 * rastgele 6 hex son ek atılır. Yeniden adlandırılmış projelerde ad olduğu gibi kullanılır.
 */
export function deploymentLabelSource(deployment) {
  const name = String(deployment?.name ?? "");
  let managedLabel = null;
  try { managedLabel = new URL(String(deployment?.domain ?? "")).hostname.split(".")[0]; } catch { managedLabel = null; }
  if (managedLabel && managedLabel === name.toLowerCase() && /-[0-9a-f]{6}$/.test(managedLabel)) {
    return name.slice(0, -7);
  }
  return name;
}

/** Çakışmada denenecek etiketler: etiket, etiket-2 … etiket-9. */
export function subdomainCandidates(label) {
  const base = validateSubdomainLabel(label);
  return [base, ...Array.from({ length: 8 }, (_, index) => `${base}-${index + 2}`)];
}

/** hostname alan adına eşit ya da etiket sınırında onun altında mı (evilajans.com ≠ ajans.com). */
export function hostUnderDomain(hostname, domain) {
  const host = String(hostname ?? "").toLowerCase().replace(/\.$/, "");
  const base = String(domain ?? "").toLowerCase().replace(/\.$/, "");
  if (!host || !base) return false;
  return host === base || host.endsWith(`.${base}`);
}

/** Verilen alan adları arasından hostname'i kapsayan en özgül (en uzun) olanı seçer. */
export function matchAccountDomain(hostname, domains) {
  let best = null;
  for (const entry of domains) {
    if (hostUnderDomain(hostname, entry.domain) && (!best || entry.domain.length > best.domain.length)) best = entry;
  }
  return best;
}

/** Joker CNAME hedefi: ACCOUNT_DOMAIN_EDGE_HOST, yoksa edge.<DEPLOY_BASE_DOMAIN>; ikisi de yoksa null. */
export function accountDomainEdgeTarget(env = process.env) {
  const explicit = String(env.ACCOUNT_DOMAIN_EDGE_HOST || "").trim().toLowerCase().replace(/\.$/, "");
  if (explicit) return explicit;
  const base = String(env.DEPLOY_BASE_DOMAIN || "").trim().toLowerCase().replace(/^\.+|\.+$/g, "");
  return base ? `edge.${base}` : null;
}

/**
 * Yeni hesap alan adına özel joker CNAME hedefi: <8 hex>.<edge>. Edge DEPLOY_BASE_DOMAIN'in
 * alt adıysa *.<taban> jokeri bunu bugün aynı IP'ye çözer; ikinci sunucuda yalnız bu ad
 * başka sunucuya çevrilerek alan adı müşteriye dokunmadan taşınır. Aksi hâlde null (ortak edge).
 */
export function newAccountDomainEdgeHost(env = process.env, randomHex = () => crypto.randomBytes(4).toString("hex")) {
  const edge = accountDomainEdgeTarget(env);
  const base = String(env.DEPLOY_BASE_DOMAIN || "").trim().toLowerCase().replace(/^\.+|\.+$/g, "");
  if (!edge || !base || edge === base || !hostUnderDomain(edge, base)) return null;
  return `${randomHex()}.${edge}`;
}

/**
 * Kullanıcıya gösterilen kayıtlar: BEKLEYEN → TXT (_deployvera.<alan>) + joker CNAME, DOĞRULANMIŞ → yalnız
 * joker CNAME. Joker kayıt `*.<taban>.<alan>` (taban yoksa `*.<alan>`) adındadır; TXT her zaman kök alandadır.
 */
export function buildAccountDomainRecords({ domain, status, token, edgeTarget, baseLabel = null }) {
  const records = [];
  if (status !== "VERIFIED") {
    records.push({ type: "TXT", name: `_deployvera.${domain}`, value: String(token), purpose: "OWNERSHIP" });
  }
  if (edgeTarget) records.push(buildWildcardRecord(accountDomainZone(domain, baseLabel), edgeTarget));
  return records;
}

/**
 * `domain` joker kaydın bulunduğu bölgedir (taban varsa accountDomainZone çıktısı).
 * Rastgele dv-<8 hex> etiketi çözümlenip edge hedefiyle karşılaştırılır.
 * true/false; hedef yoksa ya da çözümleyici beklenmedik biçimde patlarsa null.
 */
export async function checkWildcardDns(domain, edgeTarget, { resolver = dns, randomHex } = {}) {
  if (!edgeTarget) return null;
  const hex = (randomHex ?? (() => crypto.randomBytes(4).toString("hex")))();
  try {
    return await pointsTo(`dv-${hex}.${domain}`, edgeTarget, resolver);
  } catch {
    return null;
  }
}

/**
 * Otomatik atama sırası. Bağımlılıklar enjekte edilir (testte sahte, üretimde gerçek):
 *   defaultDomain(userId) -> { domain, baseLabel? } | null
 *   verifiedDomain(userId, domain) -> { domain, baseLabel? } | null  (yalnız kullanıcının DOĞRULANMIŞ alanı; tam eşleşme)
 *   deployment(userId, deploymentId) -> { name } | null
 *   assign(userId, deploymentId, hostname) -> deployment (CUSTOM_DOMAIN_IN_USE fırlatabilir)
 * `domain` verilirse yalnız kullanıcının kendi doğrulanmış alanı olabilir; aksi hâlde
 * (bilinmeyen/doğrulanmamış/başkasının) sessizce atlanır, varsayılana düşülmez.
 * Dönüş: { deployment, hostname } ya da null (opt-out / uygun alan yok).
 */
export function normalizeChosenDomain(value) {
  if (typeof value !== "string") return null;
  const name = value.trim().toLowerCase().replace(/\.$/, "");
  return name && name.length <= 253 ? name : null;
}

export async function runAutoAssign(userId, deploymentId, { label, domain, optOut = false } = {}, deps) {
  if (optOut) return null;
  let target;
  if (domain !== undefined && domain !== null && domain !== "") {
    const chosen = normalizeChosenDomain(domain);
    if (!chosen) return null;
    target = await deps.verifiedDomain(userId, chosen);
  } else {
    target = await deps.defaultDomain(userId);
  }
  if (!target) return null;
  let base = label;
  if (base === undefined || base === null || base === "") {
    const current = await deps.deployment(userId, deploymentId);
    if (!current) return null;
    base = defaultSubdomainLabel(deploymentLabelSource(current));
  }
  for (const candidate of subdomainCandidates(base)) {
    const hostname = subdomainHost(candidate, target.domain, target.baseLabel);
    try {
      return { deployment: await deps.assign(userId, deploymentId, hostname), hostname };
    } catch (error) {
      if (error?.code !== "CUSTOM_DOMAIN_IN_USE") throw error;
    }
  }
  throw Object.assign(new Error("Alt alan adı için boş etiket bulunamadı"), { code: "CUSTOM_DOMAIN_IN_USE" });
}
