import crypto from "node:crypto";
import dns from "node:dns/promises";
import { withUser } from "./db-context.js";
import {
  CustomDomainError,
  normalizeCustomDomain,
  verifyCustomDomainOwnership,
} from "./custom-domains.js";
import {
  accountDomainZone,
  normalizeBaseLabel,
  subdomainHost,
  ACCOUNT_DOMAIN_LIMIT,
  AUTO_ASSIGN_TIMEOUT_MS,
  AccountDomainError,
  accountDomainEdgeTarget,
  newAccountDomainEdgeHost,
  buildAccountDomainRecords,
  checkWildcardDns,
  defaultSubdomainLabel,
  hostUnderDomain,
  runAutoAssign,
  subdomainCandidates,
  validateSubdomainLabel,
} from "./account-domain-core.js";
import { findInheritedAccountDomain, listVerifiedAccountDomains } from "./account-domain-store.js";
import { DeployError, findDeployment, setCustomDomain } from "./deployments.js";
import { activeRegistrar } from "./domain-registrations.js";
import { BASE_DOMAIN } from "./coolify.js";

export {
  ACCOUNT_DOMAIN_LIMIT,
  AUTO_ASSIGN_TIMEOUT_MS,
  AccountDomainError,
  accountDomainEdgeTarget,
  defaultSubdomainLabel,
  findInheritedAccountDomain,
  normalizeBaseLabel,
  validateSubdomainLabel,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notFound = () => new AccountDomainError("ACCOUNT_DOMAIN_NOT_FOUND", "Alan adı bulunamadı");

function mapUniqueViolation(error) {
  if (error?.code !== "23505") return error;
  const constraint = String(error.constraint_name ?? error.constraint ?? "");
  if (constraint.includes("verified_domain")) {
    return new AccountDomainError("ACCOUNT_DOMAIN_IN_USE", "Bu alan adı başka bir hesapta doğrulanmış");
  }
  return new AccountDomainError("ACCOUNT_DOMAIN_EXISTS", "Bu alan adı hesabınızda zaten ekli");
}

async function projectsUnder(userId, domain) {
  const rows = await withUser(userId, (tx) => tx`
    SELECT id, name, custom_domain FROM deployments
    WHERE user_id = ${userId} AND custom_domain IS NOT NULL
    ORDER BY created_at DESC
  `);
  return rows
    .filter((row) => hostUnderDomain(row.custom_domain, domain))
    .map((row) => ({ deploymentId: row.id, deploymentName: row.name, hostname: row.custom_domain }));
}

// Satırın kendi edge adı (yeni alan adları) yoksa ortak edge; eski müşteri kayıtları değişmez.
async function view(row, userId, edgeTarget) {
  return {
    id: row.id,
    domain: row.domain,
    status: row.status,
    baseLabel: row.base_label ?? null,
    wildcardName: `*.${accountDomainZone(row.domain, row.base_label)}`,
    autoAssign: row.auto_assign,
    wildcardReady: row.wildcard_ready ?? null,
    wildcardCheckedAt: row.wildcard_checked_at ?? null,
    verifiedAt: row.verified_at ?? null,
    registrationId: row.registration_id ?? null,
    createdAt: row.created_at,
    records: buildAccountDomainRecords({
      domain: row.domain, status: row.status, token: row.verification_token, edgeTarget: row.edge_host || edgeTarget, baseLabel: row.base_label,
    }),
    projects: await projectsUnder(userId, row.domain),
  };
}

async function loadRow(userId, id) {
  if (!UUID.test(String(id))) throw notFound();
  const [row] = await withUser(userId, (tx) => tx`
    SELECT * FROM account_domains WHERE id = ${id} AND user_id = ${userId}
  `);
  if (!row) throw notFound();
  return row;
}

/** GET /account-domains */
export async function listAccountDomains(userId, { env = process.env } = {}) {
  const edgeTarget = accountDomainEdgeTarget(env);
  const rows = await withUser(userId, (tx) => tx`
    SELECT * FROM account_domains WHERE user_id = ${userId} ORDER BY created_at
  `);
  return { edgeTarget, domains: await Promise.all(rows.map((row) => view(row, userId, edgeTarget))) };
}

async function refreshWildcard(userId, row, { resolver, edgeTarget }) {
  const ready = await checkWildcardDns(accountDomainZone(row.domain, row.base_label), row.edge_host || edgeTarget, { resolver });
  const [updated] = await withUser(userId, (tx) => tx`
    UPDATE account_domains
    SET wildcard_ready = ${ready}, wildcard_checked_at = now(), updated_at = now()
    WHERE id = ${row.id} AND user_id = ${userId}
    RETURNING *
  `);
  return updated ?? row;
}

/** Kayıt aracısında alınmış ad: joker CNAME en iyi çabayla yazılır, hata yalnız wildcardReady:false bırakır. */
async function writeRegistrarWildcard(domain, edgeTarget, registrar, baseLabel = null) {
  if (!registrar?.supportsDns || !edgeTarget) return;
  try {
    await registrar.setDnsRecords(domain, [{ type: "CNAME", name: `*.${accountDomainZone(domain, baseLabel)}`, value: edgeTarget }]);
  } catch (error) {
    console.warn(`[account-domains] joker DNS kaydı yazılamadı: ${error?.code ?? error?.name ?? "hata"}`);
  }
}

/** POST /account-domains */
export async function createAccountDomain(userId, input, {
  resolver = dns, registrar, env = process.env, baseLabel: baseLabelInput = null,
} = {}) {
  const baseLabel = normalizeBaseLabel(baseLabelInput);
  let domain;
  try {
    domain = normalizeCustomDomain(input);
  } catch (error) {
    if (error instanceof CustomDomainError) {
      throw new AccountDomainError("ACCOUNT_DOMAIN_INVALID", "Geçerli bir alan adı girin (ör. ajans.com)");
    }
    throw error;
  }
  const edgeTarget = accountDomainEdgeTarget(env);
  // Otomatik DeployVera adresleri müşteri alan adı olarak alınamaz.
  if ((BASE_DOMAIN && hostUnderDomain(domain, BASE_DOMAIN)) || (edgeTarget && hostUnderDomain(domain, edgeTarget))) {
    throw new AccountDomainError("ACCOUNT_DOMAIN_INVALID", "Otomatik DeployVera adresi alan adı olarak kullanılamaz");
  }

  const created = await withUser(userId, async (tx) => {
    // Kullanıcı başına sınır: eşzamanlı eklemeler aynı kilitte sıraya girer.
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`account-domains:${userId}`}))`;
    const [{ n }] = await tx`SELECT count(*)::int AS n FROM account_domains WHERE user_id = ${userId}`;
    if (n >= ACCOUNT_DOMAIN_LIMIT) {
      throw new AccountDomainError("ACCOUNT_DOMAIN_LIMIT", `En fazla ${ACCOUNT_DOMAIN_LIMIT} alan adı eklenebilir`);
    }
    const [taken] = await tx`SELECT account_domain_verified_by_other(${domain}) AS taken`;
    if (taken.taken) {
      throw new AccountDomainError("ACCOUNT_DOMAIN_IN_USE", "Bu alan adı başka bir hesapta doğrulanmış");
    }
    // Kayıt aracısından aldığımız ad: sahiplik domain_registrations satırıyla kanıtlı.
    const [registration] = await tx`
      SELECT id FROM domain_registrations
      WHERE user_id = ${userId} AND domain = ${domain} AND status = 'ACTIVE'
    `;
    const token = `deployvera-verification=${crypto.randomBytes(24).toString("base64url")}`;
    try {
      const [row] = await tx`
        INSERT INTO account_domains (user_id, domain, status, verification_token, registration_id, verified_at, base_label, edge_host)
        VALUES (${userId}, ${domain}, ${registration ? "VERIFIED" : "PENDING"}, ${token},
                ${registration?.id ?? null}, ${registration ? new Date() : null}, ${baseLabel}, ${newAccountDomainEdgeHost(env)})
        RETURNING *
      `;
      return { row, registered: Boolean(registration) };
    } catch (error) {
      throw mapUniqueViolation(error);
    }
  });

  if (created.registered) {
    await writeRegistrarWildcard(domain, created.row.edge_host || edgeTarget, registrar === undefined ? activeRegistrar() : registrar, baseLabel);
  }
  const row = await refreshWildcard(userId, created.row, { resolver, edgeTarget });
  return view(row, userId, edgeTarget);
}

/**
 * DeployVera'dan satın alınmış (ACTIVE) alan adını hesap alan adı yapar; faturalama döngüsünden
 * çağrılır. İdempotent: satır varsa (ör. kullanıcı daha önce elle eklemişse) sahiplik kanıtlı
 * DOĞRULANMIŞ hâle getirilir. Varsayılan yalnız makeDefault ve kullanıcının varsayılanı yoksa.
 * Joker DNS yazımı en iyi çabadır: başarısızlık satırı wildcardReady:false ("kayıtlar bekleniyor")
 * bırakır, hata fırlatmaz.
 */
export async function setupRegisteredAccountDomain(userId, domainName, { registrationId = null, makeDefault = false } = {}, {
  resolver = dns, registrar, env = process.env,
} = {}) {
  let created;
  try {
    created = await createAccountDomain(userId, domainName, { resolver, registrar, env });
  } catch (error) {
    if (error?.code !== "ACCOUNT_DOMAIN_EXISTS") throw error;
    const edgeTarget = accountDomainEdgeTarget(env);
    const row = await withUser(userId, async (tx) => {
      const [existing] = await tx`SELECT * FROM account_domains WHERE user_id = ${userId} AND lower(domain) = ${domainName.toLowerCase()}`;
      if (!existing) return null;
      try {
        const [updated] = await tx`
          UPDATE account_domains
          SET status = 'VERIFIED', verified_at = COALESCE(verified_at, now()),
              registration_id = COALESCE(registration_id, ${registrationId}), updated_at = now()
          WHERE id = ${existing.id} AND user_id = ${userId}
          RETURNING *
        `;
        return updated;
      } catch (updateError) {
        throw mapUniqueViolation(updateError);
      }
    });
    if (!row) throw error;
    await writeRegistrarWildcard(row.domain, row.edge_host || edgeTarget, registrar === undefined ? activeRegistrar() : registrar, row.base_label);
    const refreshed = await refreshWildcard(userId, row, { resolver, edgeTarget });
    created = await view(refreshed, userId, edgeTarget);
  }
  if (makeDefault) {
    const hasDefault = await withUser(userId, async (tx) => {
      const [row] = await tx`SELECT 1 AS x FROM account_domains WHERE user_id = ${userId} AND auto_assign AND id <> ${created.id}`;
      return Boolean(row);
    });
    if (!hasDefault) return setAccountDomainAutoAssign(userId, created.id, true, { env });
  }
  return created;
}

/** POST /account-domains/:id/verify */
export async function verifyAccountDomain(userId, id, { resolver = dns, env = process.env } = {}) {
  let row = await loadRow(userId, id);
  const edgeTarget = accountDomainEdgeTarget(env);
  if (row.status === "PENDING") {
    try {
      await verifyCustomDomainOwnership(row.domain, row.verification_token, resolver);
    } catch (error) {
      if (error instanceof CustomDomainError) {
        await refreshWildcard(userId, row, { resolver, edgeTarget }).catch(() => {});
        throw new AccountDomainError(
          "ACCOUNT_DOMAIN_OWNERSHIP_NOT_READY",
          `_deployvera.${row.domain} TXT kaydı doğrulama değerini içermiyor`,
        );
      }
      throw error;
    }
    try {
      const [verified] = await withUser(userId, (tx) => tx`
        UPDATE account_domains
        SET status = 'VERIFIED', verified_at = now(), updated_at = now()
        WHERE id = ${id} AND user_id = ${userId} AND status = 'PENDING'
        RETURNING *
      `);
      if (verified) row = verified;
      else row = await loadRow(userId, id);
    } catch (error) {
      throw mapUniqueViolation(error);
    }
  }
  row = await refreshWildcard(userId, row, { resolver, edgeTarget });
  return view(row, userId, edgeTarget);
}

/** PATCH /account-domains/:id — yalnız DOĞRULANMIŞ satır varsayılan olabilir; diğerleri temizlenir. */
export async function setAccountDomainAutoAssign(userId, id, autoAssign, { env = process.env } = {}) {
  if (typeof autoAssign !== "boolean") {
    throw new AccountDomainError("ACCOUNT_DOMAIN_INVALID", "autoAssign true ya da false olmalı");
  }
  await loadRow(userId, id);
  const row = await withUser(userId, async (tx) => {
    if (autoAssign) {
      const [current] = await tx`SELECT status FROM account_domains WHERE id = ${id} AND user_id = ${userId} FOR UPDATE`;
      if (!current) throw notFound();
      if (current.status !== "VERIFIED") {
        throw new AccountDomainError("ACCOUNT_DOMAIN_NOT_VERIFIED", "Önce alan adı sahipliğini doğrulayın");
      }
      await tx`
        UPDATE account_domains SET auto_assign = false, updated_at = now()
        WHERE user_id = ${userId} AND id <> ${id} AND auto_assign
      `;
    }
    const [updated] = await tx`
      UPDATE account_domains SET auto_assign = ${autoAssign}, updated_at = now()
      WHERE id = ${id} AND user_id = ${userId}
      RETURNING *
    `;
    return updated;
  });
  if (!row) throw notFound();
  return view(row, userId, accountDomainEdgeTarget(env));
}

/**
 * PATCH /account-domains/:id { baseLabel } — taban alt alan adını değiştirir (null = doğrudan alan adı).
 * Joker kayıt bölgesi değiştiği için wildcard_ready sıfırlanır ve DNS yeniden denetlenir.
 * Mevcut projeler taşınmaz; yalnız yeni atamalar yeni tabanı kullanır.
 */
export async function setAccountDomainBaseLabel(userId, id, baseLabelInput, { resolver = dns, env = process.env } = {}) {
  const baseLabel = normalizeBaseLabel(baseLabelInput);
  const current = await loadRow(userId, id);
  const edgeTarget = accountDomainEdgeTarget(env);
  if ((current.base_label ?? null) === baseLabel) return view(current, userId, edgeTarget);
  const [reset] = await withUser(userId, (tx) => tx`
    UPDATE account_domains
    SET base_label = ${baseLabel}, wildcard_ready = NULL, wildcard_checked_at = NULL, updated_at = now()
    WHERE id = ${id} AND user_id = ${userId}
    RETURNING *
  `);
  if (!reset) throw notFound();
  const row = await refreshWildcard(userId, reset, { resolver, edgeTarget });
  return view(row, userId, edgeTarget);
}

/** DELETE /account-domains/:id — altında bağlı proje varken reddedilir. */
export async function deleteAccountDomain(userId, id) {
  const row = await loadRow(userId, id);
  if ((await projectsUnder(userId, row.domain)).length) {
    throw new AccountDomainError(
      "ACCOUNT_DOMAIN_HAS_PROJECTS",
      "Bu alan adı altında bağlı projeler var; önce bağlantılarını kaldırın",
    );
  }
  await withUser(userId, (tx) => tx`DELETE FROM account_domains WHERE id = ${id} AND user_id = ${userId}`);
}

const assignHostname = (userId, deploymentId, hostname, resolver) => setCustomDomain(
  userId, deploymentId, hostname,
  { includeWww: false, ownershipProven: true, ...(resolver ? { resolver } : {}) },
);

/** POST /account-domains/:id/assign — açık etiket çakışırsa deneme yapılmaz, CUSTOM_DOMAIN_IN_USE döner. */
export async function assignAccountSubdomain(userId, id, { deploymentId, label } = {}, { resolver } = {}) {
  const row = await loadRow(userId, id);
  if (row.status !== "VERIFIED") {
    throw new AccountDomainError("ACCOUNT_DOMAIN_NOT_VERIFIED", "Önce alan adı sahipliğini doğrulayın");
  }
  if (!UUID.test(String(deploymentId ?? ""))) {
    throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  }
  let chosen;
  if (label === undefined || label === null || label === "") {
    const deployment = await findDeployment(userId, deploymentId);
    if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
    chosen = subdomainCandidates(defaultSubdomainLabel(deployment.name));
  } else {
    chosen = [validateSubdomainLabel(label)];
  }
  let lastError = null;
  for (const candidate of chosen) {
    const hostname = subdomainHost(candidate, row.domain, row.base_label);
    try {
      return { deployment: await assignHostname(userId, deploymentId, hostname, resolver), hostname };
    } catch (error) {
      if (error?.code !== "CUSTOM_DOMAIN_IN_USE") throw error;
      lastError = error;
    }
  }
  throw lastError;
}

/**
 * Yeni projeye varsayılan hesap alan adından alt alan adı atar (en iyi çaba;
 * çağıran hatayı yutar). { label, domain, optOut } istekteki accountSubdomain'den gelir.
 */
export async function autoAssignAccountSubdomain(userId, deploymentId, options = {}, { resolver } = {}) {
  return runAutoAssign(userId, deploymentId, options, {
    defaultDomain: async (id) => {
      const [row] = await withUser(id, (tx) => tx`
        SELECT domain, base_label AS "baseLabel" FROM account_domains
        WHERE user_id = ${id} AND status = 'VERIFIED' AND auto_assign
      `);
      return row ?? null;
    },
    verifiedDomain: async (id, domain) => {
      const [row] = await withUser(id, (tx) => tx`
        SELECT domain, base_label AS "baseLabel" FROM account_domains
        WHERE user_id = ${id} AND status = 'VERIFIED' AND lower(domain) = ${domain}
      `);
      return row ?? null;
    },
    deployment: (id, depId) => findDeployment(id, depId),
    assign: (id, depId, hostname) => assignHostname(id, depId, hostname, resolver),
  });
}

export { listVerifiedAccountDomains };
