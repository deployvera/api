/**
 * Motor yönetim arayüzü: Coolify kaynak uuid'lerini DeployVera sahibiyle etiketler.
 * POST /internal/engine/owners — yalnız ana makine loopback'inden, Traefik'e hiç girmeden çağrılır.
 * Kapalıyken (belirteç yok/kısa), Traefik başlığı taşıyan istekte ve yanlış belirteçte 404: uç internetten görünmez.
 * Saf mantık burada; veritabanı sorgusu enjekte edilir.
 */
import crypto from "node:crypto";

export const MIN_TOKEN_LENGTH = 32;
export const MAX_UUIDS = 500;
const UUID_RE = /^[a-z0-9]{20,32}$/;
const PROXY_HEADERS = ["x-forwarded-for", "x-forwarded-host", "x-real-ip"];
const LIMITS = { email: 254, service_label: 60, plan: 60, project: 80 };

/** Sabit zamanlı karşılaştırma: uzunluklar eşitlenmeden timingSafeEqual çağrılmaz (hash'lenir). */
export function tokenMatches(given, expected) {
  const a = crypto.createHash("sha256").update(String(given)).digest();
  const b = crypto.createHash("sha256").update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Geçerli bir uuid dizisi döner; bozuksa null. */
export function parseUuids(body) {
  const list = body?.uuids;
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_UUIDS) return null;
  if (!list.every((item) => typeof item === "string" && UUID_RE.test(item))) return null;
  return [...new Set(list)];
}

/** Admin arayüzünün kullanıcıları kısa kimlikle (id ilk 8 hane, büyük harf) gösterdiği biçim. */
export const customerCode = (userId) => String(userId).slice(0, 8).toUpperCase();

const clip = (value, max) => {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text.slice(0, max) : undefined;
};

/** plans.name i18n nesnesi ({tr,en,...}) ya da düz metin olabilir; Türkçe öncelikli. */
function planText(row) {
  const name = row.plan_name;
  const text = typeof name === "string" ? name : name?.tr ?? Object.values(name ?? {}).find((v) => typeof v === "string");
  return text || row.plan_id;
}

const LINK_VIA = new Set(["managed", "connection"]);

/** Satırları sözleşme biçimine çevirir; aynı uuid birden çok satırda gelirse ilki geçerli, bağlantılar (links) birleşir. */
export function shapeOwners(rows) {
  const owners = {};
  for (const row of rows) {
    if (!row?.resource_uuid) continue;
    if (!owners[row.resource_uuid]) {
      const entry = { kind: row.kind === "service" || row.kind === "database" ? row.kind : "application", customer: customerCode(row.user_id) };
      const fields = {
        email: clip(row.user_email, LIMITS.email), service_label: clip(row.service_label, LIMITS.service_label),
        plan: clip(planText(row), LIMITS.plan), project: clip(row.project, LIMITS.project),
      };
      for (const [key, value] of Object.entries(fields)) if (value !== undefined) entry[key] = value;
      owners[row.resource_uuid] = entry;
    }
    const entry = owners[row.resource_uuid];
    const appUuid = row.linked_app_uuid;
    if (typeof appUuid === "string" && UUID_RE.test(appUuid) && LINK_VIA.has(row.link_via)) {
      entry.links ??= [];
      if (!entry.links.some((l) => l.app_uuid === appUuid && l.via === row.link_via)) entry.links.push({ app_uuid: appUuid, via: row.link_via });
    }
  }
  return owners;
}

/**
 * Express ara katmanları: [ön kapı (kapalı/Traefik -> 404), hız sınırı, belirteç (yanlış -> 404), JSON, işleyici].
 * Ön kapı ve belirteç JSON ayrıştırmadan önce çalışır: kapalıyken bozuk gövde bile 400 sızdırmaz.
 */
export function createEngineOwnerMiddlewares({ query, rateLimiter, json, getToken, log = console }) {
  const handler = async (req, res) => {
    const uuids = parseUuids(req.body);
    if (!uuids) return res.status(400).json({ status: "Invalid uuids", code: "INVALID_UUIDS" });
    try {
      const owners = shapeOwners(await query(uuids));
      log.info?.(`[engine-owners] istenen=${uuids.length} bulunan=${Object.keys(owners).length}`);
      return res.json({ owners });
    } catch (error) {
      log.warn?.(`[engine-owners] sorgu başarısız: ${error.code ?? error.message}`);
      return res.status(500).json({ status: "Lookup failed", code: "LOOKUP_FAILED" });
    }
  };
  return engineGate({ rateLimiter, json, getToken }, handler);
}

/** Ortak kapı: ön kapı, hız sınırı, belirteç, JSON, ardından işleyici. */
export function engineGate({ rateLimiter, json, getToken = () => process.env.ENGINE_OWNER_LOOKUP_TOKEN }, handler) {
  const notFound = (res) => res.status(404).json({ status: "Not found" });
  const token = () => String(getToken() ?? "");
  const front = (req, res, next) => {
    if (token().length < MIN_TOKEN_LENGTH) return notFound(res);
    if (PROXY_HEADERS.some((name) => req.headers?.[name] !== undefined)) return notFound(res);
    return next();
  };
  const auth = (req, res, next) => {
    const match = /^Bearer (.+)$/.exec(String(req.headers?.authorization ?? ""));
    return match && tokenMatches(match[1], token()) ? next() : notFound(res);
  };
  return [front, ...(rateLimiter ? [rateLimiter] : []), auth, ...(json ? [json] : []), handler];
}
