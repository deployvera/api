import { DnsProviderError } from "./dns-providers.js";

// Cloudflare DNS için asgari istemci (Part D). Token yalnız bellekte ve tek istekte
// kullanılır; hiçbir hata mesajına, günlüğe ya da yanıta yazılmaz. Cloudflare
// yanıt gövdesi de hata mesajına taşınmaz (yalnız sabit metin + kod).

const API = "https://api.cloudflare.com/client/v4";
const TIMEOUT_MS = 8000;
const ROUTING_TYPES = new Set(["A", "AAAA", "CNAME"]);

const norm = (name) => String(name ?? "").toLowerCase().replace(/\.$/, "");
const contentKey = (type, value) => {
  const text = String(value ?? "").trim();
  if (type === "TXT") return text.replace(/^"(.*)"$/s, "$1");
  return text.toLowerCase().replace(/\.$/, "");
};

export function createCloudflareDns(token, { fetch: fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const secret = String(token ?? "").trim();
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(secret)) {
    throw new DnsProviderError("CLOUDFLARE_TOKEN_INVALID", "Cloudflare API token geçersiz");
  }

  async function call(method, path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(`${API}${path}`, {
        method,
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        redirect: "manual",
      });
    } catch {
      throw new DnsProviderError("DNS_PROVIDER_ERROR", "Cloudflare'e ulaşılamadı");
    } finally {
      clearTimeout(timer);
    }
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    if (response.status === 401) throw new DnsProviderError("CLOUDFLARE_TOKEN_INVALID", "Cloudflare API token geçersiz");
    if (response.status === 403) {
      throw new DnsProviderError("CLOUDFLARE_PERMISSION_DENIED", "Token bu alan adının DNS kayıtlarını düzenleyemiyor");
    }
    if (!response.ok || payload?.success === false) {
      throw new DnsProviderError("DNS_PROVIDER_ERROR", "Cloudflare isteği başarısız");
    }
    return payload;
  }

  async function verifyToken() {
    const payload = await call("GET", "/user/tokens/verify");
    if (payload?.result?.status !== "active") {
      throw new DnsProviderError("CLOUDFLARE_TOKEN_INVALID", "Cloudflare API token geçersiz");
    }
  }

  /** Aday bölge adlarını (en özgülden apex'e) sırayla dener; tam eşleşen bölgeyi döndürür. */
  async function findZone(candidates) {
    for (const name of candidates) {
      const payload = await call("GET", `/zones?name=${encodeURIComponent(name)}&per_page=5`);
      const zone = (payload?.result ?? []).find((item) => norm(item.name) === norm(name));
      if (zone) return { id: zone.id, name: norm(zone.name) };
    }
    throw new DnsProviderError("CLOUDFLARE_ZONE_NOT_FOUND", "Alan adı bu Cloudflare hesabında bulunamadı");
  }

  async function listRecordsAt(zoneId, names) {
    const out = [];
    for (const name of names) {
      const payload = await call("GET", `/zones/${encodeURIComponent(zoneId)}/dns_records?name=${encodeURIComponent(name)}&per_page=100`);
      for (const record of payload?.result ?? []) {
        if (norm(record.name) === name) out.push(record);
      }
    }
    return out;
  }

  /**
   * Yalnız dokunduğumuz adlardaki kayıtlara bakar. Dönüş: { create, skip, conflicts }.
   * Çakışma: aynı adda farklı yönlendirme türü (A/AAAA ↔ CNAME), CNAME/TXT için farklı içerik,
   * A/AAAA için istenen kümede olmayan eski adres, CNAME'in TXT adını kapatması.
   */
  function plan(records, existing) {
    const create = [];
    const skip = [];
    const conflicts = new Map();
    const addConflict = (found, wanted) => {
      if (!conflicts.has(found.id)) {
        conflicts.set(found.id, { id: found.id, type: found.type, name: norm(found.name), existing: String(found.content), wanted });
      }
    };
    for (const wanted of records) {
      const name = norm(wanted.name);
      const atName = existing.filter((item) => norm(item.name) === name);
      const identical = atName.some((item) =>
        item.type === wanted.type && contentKey(item.type, item.content) === contentKey(wanted.type, wanted.value));
      if (identical) skip.push(wanted); else create.push(wanted);

      const wantedValues = new Set(records
        .filter((other) => norm(other.name) === name && other.type === wanted.type)
        .map((other) => contentKey(other.type, other.value)));
      for (const found of atName) {
        if (found.type === wanted.type && contentKey(found.type, found.content) === contentKey(wanted.type, wanted.value)) continue;
        if (wanted.type === "TXT") {
          if (found.type === "CNAME") addConflict(found, wanted);
          else if (found.type === "TXT" && name.startsWith("_deployvera.") && !wantedValues.has(contentKey("TXT", found.content))) addConflict(found, wanted);
        } else if (wanted.type === "CNAME") {
          if (ROUTING_TYPES.has(found.type)) {
            if (!(found.type === "CNAME" && wantedValues.has(contentKey("CNAME", found.content)))) addConflict(found, wanted);
          }
        } else if (found.type === "CNAME") {
          addConflict(found, wanted);
        } else if (found.type === wanted.type && !wantedValues.has(contentKey(found.type, found.content))) {
          addConflict(found, wanted);
        }
      }
    }
    return { create, skip, conflicts: [...conflicts.values()] };
  }

  /**
   * records: [{ type, name, value, ... }]. replaceConflicts yalnızca çakışan kayıtları (kimliğiyle)
   * siler; başka adlara/kayıtlara dokunulmaz. Kayıtlar proxied:false, TTL otomatik (1) yazılır.
   */
  async function apply({ zoneCandidates, records, replaceConflicts = false }) {
    await verifyToken();
    const zone = await findZone(zoneCandidates);
    const names = [...new Set(records.map((record) => norm(record.name)))];
    const existing = await listRecordsAt(zone.id, names);
    const { create, skip, conflicts } = plan(records, existing);
    if (conflicts.length && !replaceConflicts) {
      const error = new DnsProviderError("DNS_RECORD_CONFLICT", "Aynı adda çakışan DNS kayıtları var");
      error.conflicts = conflicts.map(({ id, ...rest }) => rest);
      throw error;
    }
    for (const conflict of conflicts) {
      await call("DELETE", `/zones/${encodeURIComponent(zone.id)}/dns_records/${encodeURIComponent(conflict.id)}`);
    }
    for (const record of create) {
      await call("POST", `/zones/${encodeURIComponent(zone.id)}/dns_records`, {
        type: record.type, name: norm(record.name), content: String(record.value), ttl: 1, proxied: false,
      });
    }
    return { zone: zone.name, applied: create, skipped: skip };
  }

  return { verifyToken, findZone, listRecordsAt, plan, apply };
}
