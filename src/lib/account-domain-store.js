import { withUser } from "./db-context.js";
import { matchAccountDomain } from "./account-domain-core.js";

// deployments.js ile account-domains.js ikisi de buradan okur; bu dosya
// deployments.js'i içe aktarmaz (döngüsel bağımlılık olmasın).

/** Kullanıcının DOĞRULANMIŞ hesap alan adları (RLS + açık user_id süzgeci). */
export async function listVerifiedAccountDomains(userId) {
  const rows = await withUser(userId, (tx) => tx`
    SELECT id, domain, auto_assign, base_label FROM account_domains
    WHERE user_id = ${userId} AND status = 'VERIFIED'
    ORDER BY domain
  `);
  return rows.map((row) => ({ id: row.id, domain: row.domain, autoAssign: row.auto_assign, baseLabel: row.base_label ?? null }));
}

/**
 * hostname, AYNI kullanıcının doğrulanmış bir hesap alan adına eşitse ya da
 * etiket sınırında altındaysa o alan adını döndürür; değilse null. Başka
 * kullanıcının satırları RLS nedeniyle zaten görünmez.
 */
export async function findInheritedAccountDomain(userId, hostname) {
  return matchAccountDomain(hostname, await listVerifiedAccountDomains(userId));
}
