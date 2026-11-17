import { appsNoindexDomains, applicationDomains, sameDomainSet } from "./apps-noindex.js";

/**
 * Her uygulama için Coolify'dan okunan GÜNCEL alan adlarıyla istenen `noindex_domains` hesaplanır (müşteri
 * tablolarından yalnız uuid listesi gelir). Idempotent: zaten doğru olanlar `unchanged`, okunamayanlar `failed`.
 * -> [{ uuid, status: "update"|"unchanged"|"failed", desired?, error? }]
 */
export async function planApplicationNoindex(uuids, { getApplication, base }) {
  const plan = [];
  for (const uuid of [...new Set(uuids)]) {
    try {
      const application = await getApplication(uuid);
      const desired = appsNoindexDomains(applicationDomains(application), base);
      plan.push({ uuid, status: sameDomainSet(desired, application?.noindex_domains) ? "unchanged" : "update", desired });
    } catch (error) {
      plan.push({ uuid, status: "failed", error: `${error.status ?? ""} ${error.message}`.trim() });
    }
  }
  return plan;
}

/** Yalnız `update` satırlarını PATCH eder; sonuç satırlarına `applied`/`failed` yazar. Kuru çalışmada çağrılmaz. */
export async function applyApplicationNoindex(plan, { patchNoindex }) {
  const results = [];
  for (const item of plan) {
    if (item.status !== "update") { results.push(item); continue; }
    try {
      await patchNoindex(item.uuid, item.desired);
      results.push({ ...item, status: "applied" });
    } catch (error) {
      results.push({ ...item, status: "failed", error: `${error.status ?? ""} ${error.message}`.trim() });
    }
  }
  return results;
}
