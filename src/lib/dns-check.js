import dns from "node:dns/promises";
import { pointsTo } from "./custom-domains.js";
import { checkWildcardDns } from "./account-domain-core.js";
import { DnsProviderError } from "./dns-providers.js";
import { txtValueMatches } from "./dns-txt.js";

// POST /dns/check çekirdeği (Part D): salt okunur, DB/Redis'siz. Her satır için DNS'te
// görülüp görülmediğini söyler. DNS hataları satırı seen:false yapar; yalnızca TÜM
// sorgular çözümleme hatasıyla bitip hiçbir satır görülmediyse DNS_PROVIDER_LOOKUP_FAILED.

const NO_ANSWER = new Set(["ENODATA", "ENOTFOUND", "NXDOMAIN"]);

async function txtSeen(name, value, resolver) {
  const rows = await resolver.resolveTxt(name);
  return (rows ?? []).some((row) => txtValueMatches(row, value));
}

/** records: DnsRecord[]; managedHost: yönlendirme hedefi (dağıtım için dnsTarget). */
export async function checkRecordsSeen(records, { managedHost, resolver: baseResolver = dns, randomHex } = {}) {
  // Çözümleyiciyi sarıp gerçek hata (zaman aşımı, SERVFAIL…) ile yanıt/"kayıt yok" ayrımını sayarız;
  // pointsTo içindeki hatalar yutulduğu için satır düzeyinde sayım yetmez.
  let failures = 0;
  let answered = 0;
  const resolver = new Proxy(baseResolver, {
    get(target, prop) {
      const fn = target[prop];
      if (typeof fn !== "function") return fn;
      return async (...args) => {
        try { const out = await fn.apply(target, args); answered += 1; return out; } catch (error) {
          if (NO_ANSWER.has(error?.code)) answered += 1; else failures += 1;
          throw error;
        }
      };
    },
  });
  const guard = async (fn) => { try { return await fn(); } catch { return false; } };
  const rows = records.map((record) => ({ ...record, seen: false }));

  // Apex A/AAAA satırları tek karar: apex hedefe yönleniyorsa hepsi görüldü sayılır.
  const apexRows = rows.filter((row) => row.note === "APEX_A_RECORD");
  const apexSeen = apexRows.length ? await guard(() => pointsTo(apexRows[0].name, managedHost, resolver)) : false;

  await Promise.all(rows.map(async (row) => {
    if (row.type === "TXT") row.seen = await guard(() => txtSeen(row.name, row.value, resolver));
    else if (row.note === "APEX_A_RECORD") row.seen = apexSeen;
    else if (row.note === "WILDCARD") {
      const result = await guard(() => checkWildcardDns(row.name.replace(/^\*\./, ""), row.value, { resolver, randomHex }));
      row.seen = result === true;
    } else row.seen = await guard(() => pointsTo(row.name, managedHost, resolver));
  }));

  if (rows.length && failures > 0 && answered === 0 && rows.every((row) => !row.seen)) {
    throw new DnsProviderError("DNS_PROVIDER_LOOKUP_FAILED", "DNS sorgulanamadı");
  }
  return { records: rows, ready: rows.every((row) => row.seen) };
}
