import crypto from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import sql from "../config/db.js";
import { redactBuildLog } from "./build-log-sanitizer.js";

/**
 * Operasyon logu arşivi (db/133_log_archive.sql). Hukuki bir talep için kanıt:
 * derleme/dağıtım logları, yaşam döngüsü işlemleri ve çalışma anı görüntüleri.
 *
 * Tasarım kararı — SIRLARI MASKELENMİŞ METİN saklanır:
 *   Arşiv bir yıl yaşar ve resmi makamlara verilebilir. Müşteri sırlarının
 *   (env değerleri, token, URL içi parola) ikinci bir kalıcı yerde durması
 *   hem sızıntı yüzeyi hem KVKK yükü olurdu. "Ne oldu, ne zaman, kim yaptı"
 *   kanıtı için sırlar gerekmez. Ham log Coolify'da (kendi saklama süresiyle)
 *   kalır; hash'ler maskelenmiş metin üzerinden hesaplanır.
 */

export const ARCHIVE_KINDS = Object.freeze(["BUILD", "LIFECYCLE", "RUNTIME_SNAPSHOT"]);
export const MAX_GZIP_BYTES = 5 * 1024 * 1024;
export const DEFAULT_RETENTION_DAYS = 365;
export const MAX_RETENTION_DAYS = 3650;
const CHAIN_PAGE = 20;
const PURGE_BATCH = 2000;
const PURGE_MAX_ROUNDS = 50;

export function logArchiveConfig(env = process.env) {
  const days = Number(env.LOG_ARCHIVE_RETENTION_DAYS);
  return {
    // Yakalama: varsayılan AÇIK. Kapatmak yeni kanıt üretimini durdurur.
    enabled: env.LOG_ARCHIVE_ENABLED !== "false",
    // Günlük saklama temizliği: varsayılan KAPALI; platform kayıtları süresiz durur.
    purgeEnabled: env.LOG_ARCHIVE_PURGE_ENABLED === "true",
    // Yasal olarak 1 yılın altına inilmez; uzatılabilir.
    retentionDays: Number.isInteger(days) && days >= DEFAULT_RETENTION_DAYS && days <= MAX_RETENTION_DAYS
      ? days
      : DEFAULT_RETENTION_DAYS,
  };
}

// ------------------------------------------------------------ saf yardımcılar ---

export const sha256Hex = (value) => crypto.createHash("sha256").update(value).digest("hex");

export function chainKeyFor({ deploymentId = null, userId = null } = {}) {
  if (deploymentId) return `deployment:${deploymentId}`;
  if (userId) return `user:${userId}`;
  return "global";
}

/** SQL log_archive_chain_hash() ile birebir aynı biçim (satır sonu ayraçlı UTF-8). */
export function chainHash({
  prev = null, contentSha256, chainKey, kind, source, buildRef = null,
  occurredUs, byteSize, truncated = false, userId = null, deploymentId = null,
}) {
  return sha256Hex([
    "dv-log-archive-v1",
    prev ?? "",
    contentSha256,
    chainKey,
    kind,
    source,
    buildRef ?? "",
    String(occurredUs),
    String(byteSize),
    String(Boolean(truncated)),
    userId ?? "",
    deploymentId ?? "",
  ].join("\n"));
}

export const occurredMicros = (date) => Math.floor(new Date(date).getTime()) * 1000;

/**
 * Ortak sanitizer'ın ÜSTÜNE arşive özgü üç ek maske: (1) `-e KEY=VALUE`
 * argümanlarının değeri anahtar adı ne olursa olsun, (2) herhangi bir şemadaki
 * URL'de userinfo (postgres://kullanici:parola@host), (3) çıplak hassas anahtar
 * atamaları (`token=...`, `password: ...`; ortak sanitizer yalnız öneki olan
 * anahtarları yakalar). Hiçbiri kanıt için gerekli değil, hepsi sır taşıyabilir.
 */
const BARE_SECRET_ASSIGNMENT = /(\b(?:pass(?:word|wd)?|secret|token|api[_-]?key|private[_-]?key|credentials?|authorization|cookie)\b["']?\s*[=:]\s*)(?:'[^']*'|"[^"]*"|[^\s,}&]+)/gi;

export function redactForArchive(value) {
  return redactBuildLog(value)
    .replace(
      /((?:^|\s)-e\s+)([A-Za-z_][A-Za-z0-9_]*)=(?:'[^']*'|"[^"]*"|\S+)/g,
      (_whole, prefix, key) => `${prefix}${key}=[REDACTED]`,
    )
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+)(?::[^\s/@]*)?@/gi, "$1[REDACTED]@")
    .replace(BARE_SECRET_ASSIGNMENT, "$1[REDACTED]");
}

/** Coolify derleme kaydı (JSON dizisi veya düz metin) -> zaman damgalı düz metin. */
export function formatBuildLog(raw) {
  if (!raw) return "";
  let lines;
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    lines = Array.isArray(parsed)
      ? parsed.map((entry) => {
        const output = String(entry?.output ?? "");
        return entry?.timestamp ? `[${entry.timestamp}] ${output}` : output;
      })
      : [String(raw)];
  } catch {
    lines = [String(raw)];
  }
  return lines
    .join("\n")
    .replace(/\[?\d*(?:;\d+){2,}m/g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function truncationMarker(removedBytes, cap) {
  return `\n[...DeployVera arsivi: ${removedBytes} bayt kesildi; sikistirilmis ${cap} bayt siniri...]\n`;
}

/**
 * Metni maskeler, sıkıştırır; sıkıştırılmış boyut sınırı aşılırsa baştan ve
 * sondan yarı yarıya koruyup ortayı bir işaret satırıyla keser (başlangıç ve
 * hata sonu ikisi de kanıttır). Dönen `text` HASH'İN ve saklanan içeriğin
 * kendisidir.
 */
export function prepareArchiveEntry(rawText, { maxGzipBytes = MAX_GZIP_BYTES, redact = redactForArchive } = {}) {
  const redacted = redact(rawText ?? "");
  let text = redacted;
  let truncated = false;
  let gzip = gzipSync(Buffer.from(text, "utf8"));
  let keep = Buffer.byteLength(text, "utf8");
  for (let round = 0; gzip.length > maxGzipBytes && round < 40; round += 1) {
    truncated = true;
    const ratio = Math.max(0.1, (maxGzipBytes / gzip.length) * 0.9);
    keep = Math.max(1024, Math.floor(keep * ratio));
    const buffer = Buffer.from(redacted, "utf8");
    const half = Math.floor(keep / 2);
    const head = buffer.subarray(0, half).toString("utf8");
    const tail = buffer.subarray(buffer.length - half).toString("utf8");
    text = `${head}${truncationMarker(buffer.length - half * 2, maxGzipBytes)}${tail}`;
    gzip = gzipSync(Buffer.from(text, "utf8"));
  }
  if (gzip.length > maxGzipBytes) throw new Error("LOG_ARCHIVE_ENTRY_TOO_LARGE");
  return {
    text,
    gzip,
    sha256: sha256Hex(text),
    byteSize: Buffer.byteLength(text, "utf8"),
    truncated,
  };
}

/**
 * Sıralı (seq) bir zincir dilimini doğrular. Her satır: { id, seq, content (düz
 * metin), content_sha256, prev_sha256, chain_sha256, byte_size, occurred_us, ... }.
 *
 * Dilimin İLK satırının prev_sha256 değeri çapa kabul edilir (saklama süresi
 * dolan eski satırlar silinmiş olabilir). Sayfalı doğrulamada önceki sayfanın
 * son zincir hash'i `expectedPrev` olarak verilir.
 */
export function verifyChainSlice(rows, { expectedPrev } = {}) {
  let previous = null;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const fail = (reason) => ({
      ok: false, checked: index, brokenAt: index, brokenId: row.id ?? null, reason,
      headChainSha256: previous?.chain_sha256 ?? null,
      anchorPrevSha256: rows[0]?.prev_sha256 ?? null,
    });
    const content = String(row.content ?? "");
    if (sha256Hex(content) !== row.content_sha256) return fail("CONTENT_HASH_MISMATCH");
    if (Buffer.byteLength(content, "utf8") !== Number(row.byte_size)) return fail("SIZE_MISMATCH");
    if (previous) {
      if (row.prev_sha256 !== previous.chain_sha256) return fail("PREV_LINK_MISMATCH");
    } else if (expectedPrev !== undefined && (row.prev_sha256 ?? null) !== (expectedPrev ?? null)) {
      return fail("PREV_LINK_MISMATCH");
    }
    const expected = chainHash({
      prev: row.prev_sha256, contentSha256: row.content_sha256, chainKey: row.chain_key,
      kind: row.kind, source: row.source, buildRef: row.build_ref,
      occurredUs: Number(row.occurred_us), byteSize: Number(row.byte_size),
      truncated: row.truncated, userId: row.user_id, deploymentId: row.deployment_id,
    });
    if (expected !== row.chain_sha256) return fail("CHAIN_HASH_MISMATCH");
    previous = row;
  }
  return {
    ok: true, checked: rows.length, brokenAt: null, brokenId: null, reason: null,
    headChainSha256: previous?.chain_sha256 ?? null,
    anchorPrevSha256: rows[0]?.prev_sha256 ?? null,
  };
}

const iso = (value) => (value instanceof Date ? value.toISOString() : value ?? null);

/** Listede dönen satırı API biçimine çevirir (içerik yok, yalnız üst veri). */
export function entryMetadata(row) {
  return {
    id: row.id,
    seq: Number(row.seq),
    chainKey: row.chain_key,
    deploymentId: row.deployment_id,
    userId: row.user_id,
    kind: row.kind,
    source: row.source,
    buildRef: row.build_ref,
    occurredAt: iso(row.occurred_at),
    byteSize: Number(row.byte_size),
    gzipSize: row.gzip_size === undefined ? undefined : Number(row.gzip_size),
    truncated: Boolean(row.truncated),
    contentSha256: row.content_sha256,
    prevSha256: row.prev_sha256,
    chainSha256: row.chain_sha256,
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
  };
}

const withContent = (row) => ({ ...row, occurred_us: Number(row.occurred_us), content: gunzipSync(row.content_gzip).toString("utf8") });

/**
 * Dışa aktarma manifesti: hash'ler + zincir doğrulama sonucu. `includeContent`
 * ile maskelenmiş metin de gömülür (toplam düz metin sınırı aşılırsa reddedilir).
 */
export function buildExportManifest({
  entries, verification, filters, requestedBy, legalReference, generatedAt = new Date(),
  includeContent = false, maxContentBytes = 20 * 1024 * 1024,
}) {
  let total = 0;
  const items = entries.map((row) => {
    const meta = entryMetadata(row);
    if (!includeContent) return meta;
    total += Number(row.byte_size);
    if (total > maxContentBytes) throw Object.assign(new Error("LOG_ARCHIVE_EXPORT_TOO_LARGE"), { code: "LOG_ARCHIVE_EXPORT_TOO_LARGE" });
    return { ...meta, content: row.content ?? gunzipSync(row.content_gzip).toString("utf8") };
  });
  const body = {
    format: "deployvera-log-archive-export/1",
    generatedAt: iso(generatedAt),
    requestedBy: requestedBy ?? null,
    legalReference: legalReference ?? null,
    filters: filters ?? {},
    redaction: "Sirlar maskelenmis metin saklanir; ham loglar Coolify'da kalir.",
    verification,
    entryCount: items.length,
    entries: items,
  };
  return { ...body, manifestSha256: sha256Hex(JSON.stringify(body)) };
}

// --------------------------------------------------------------- veritabanı ---

/** Maskelenmiş içeriği hash'ler, sıkıştırır ve arşive ekler. Sunucu bağlamı gerektirir. */
export async function archiveLog({
  deploymentId = null, userId = null, kind, source, buildRef = null, occurredAt = new Date(),
  text, retentionDays = logArchiveConfig().retentionDays, maxGzipBytes = MAX_GZIP_BYTES, db = sql,
}) {
  if (!ARCHIVE_KINDS.includes(kind)) throw new Error("INVALID_LOG_ARCHIVE_KIND");
  const entry = prepareArchiveEntry(text, { maxGzipBytes });
  const [row] = await db`
    SELECT * FROM log_archive_append(
      ${deploymentId}::uuid, ${userId}::uuid, ${kind}, ${String(source).slice(0, 64)}, ${buildRef},
      ${new Date(occurredAt)}::timestamptz, ${entry.byteSize}, ${entry.truncated},
      ${entry.gzip}::bytea, ${entry.sha256}, ${retentionDays}
    )
  `;
  return {
    id: row.entry_id, inserted: row.inserted, chainSha256: row.chain_sha256,
    truncated: entry.truncated, byteSize: entry.byteSize,
  };
}

export async function listArchive(
  { deploymentId = null, userId = null, kind = null, from = null, to = null, limit = 100, offset = 0 } = {},
  { db = sql } = {},
) {
  if (kind && !ARCHIVE_KINDS.includes(kind)) throw new Error("INVALID_LOG_ARCHIVE_KIND");
  const rows = await db`
    SELECT * FROM admin_log_archive_list(
      ${deploymentId}::uuid, ${userId}::uuid, ${kind},
      ${from ? new Date(from) : null}::timestamptz, ${to ? new Date(to) : null}::timestamptz,
      ${limit}, ${offset}
    )
  `;
  return rows.map(entryMetadata);
}

/** Tek kaydı gunzip edilmiş metniyle döndürür; içerik hash'i de doğrulanır. */
export async function getArchiveEntry(id, { db = sql } = {}) {
  const [row] = await db`SELECT * FROM admin_log_archive_get(${id}::uuid)`;
  if (!row) return null;
  const content = gunzipSync(row.content_gzip).toString("utf8");
  return { ...entryMetadata(row), content, contentVerified: sha256Hex(content) === row.content_sha256 };
}

/**
 * Bir zinciri baştan sona doğrular; sayfa sayfa okur (satır başına 5 MB'a kadar).
 * `onRows(rows)` verilirse her sayfa (içerikle) ayrıca aktarılır (dışa aktarma).
 */
export async function verifyChain({ deploymentId = null, userId = null, chainKey = null } = {}, { db = sql, onRows } = {}) {
  const key = chainKey ?? chainKeyFor({ deploymentId, userId });
  let afterSeq = 0;
  let expectedPrev;
  let checked = 0;
  let head = null;
  let anchor = null;
  for (;;) {
    const page = (await db`SELECT * FROM admin_log_archive_chain(${key}, ${afterSeq}, ${CHAIN_PAGE})`).map(withContent);
    if (!page.length) break;
    const result = verifyChainSlice(page, { expectedPrev });
    if (checked === 0) anchor = result.anchorPrevSha256;
    if (!result.ok) {
      return {
        ok: false, chainKey: key, checked: checked + result.checked, reason: result.reason,
        brokenId: result.brokenId, headChainSha256: head, anchorPrevSha256: anchor,
      };
    }
    if (onRows) await onRows(page);
    checked += page.length;
    head = result.headChainSha256;
    expectedPrev = head;
    afterSeq = Number(page[page.length - 1].seq);
    if (page.length < CHAIN_PAGE) break;
  }
  return { ok: true, chainKey: key, checked, reason: null, brokenId: null, headChainSha256: head, anchorPrevSha256: anchor };
}

/** Günlük saklama işi: süresi dolmuşları (2000'lik partiler) siler, toplam adedi döndürür. */
export async function purgeExpired({ db = sql } = {}) {
  let total = 0;
  for (let round = 0; round < PURGE_MAX_ROUNDS; round += 1) {
    const [{ purge_expired_log_archive: deleted }] = await db`SELECT purge_expired_log_archive()`;
    total += deleted;
    if (deleted < PURGE_BATCH) break;
  }
  return total;
}
