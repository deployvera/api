import { withUser } from "./db-context.js";
import {
  APPROVAL_TTL_MINUTES, APPROVAL_MAX_PENDING_PER_USER, generateApprovalId, verifyApproval,
} from "./agent-approvals.js";

/** Onay deposu (RLS: kullanıcının kendi satırları). */

export async function findProjectName(userId, deploymentId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(deploymentId))) return null;
  return withUser(userId, async (tx) => {
    const [row] = await tx`SELECT name FROM deployments WHERE id = ${deploymentId} AND user_id = ${userId}`;
    return row ? row.name : null;
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Proje oluşturma onayının hedefi: kullanıcının KENDİ hizmeti (paylaşılan değil). Yoksa null. */
export async function findServiceLabel(userId, serviceId) {
  if (!UUID.test(String(serviceId))) return null;
  return withUser(userId, async (tx) => {
    const [row] = await tx`SELECT label FROM services WHERE id = ${serviceId} AND user_id = ${userId} AND status <> 'TERMINATED'`;
    return row ? String(row.label ?? "") : null;
  });
}

/** Alan adı onaylarının hedefi: kullanıcının KENDİ dağıtımı ve şu an bağlı özel alan adı. Yoksa null. */
export async function findDeploymentTarget(userId, deploymentId) {
  if (!UUID.test(String(deploymentId))) return null;
  return withUser(userId, async (tx) => {
    const [row] = await tx`SELECT name, custom_domain FROM deployments WHERE id = ${deploymentId} AND user_id = ${userId}`;
    return row ? { name: row.name, customDomain: row.custom_domain || null } : null;
  });
}

/** Aynı istek için bekleyen onay varsa yeniden kullanılır. -> { row, created } | { code: "TOO_MANY_PENDING" } */
export async function createApproval({ userId, token, fingerprint, action }) {
  return withUser(userId, async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`apr:${userId}`}, 0))`;
    const [existing] = await tx`
      SELECT * FROM agent_approvals
      WHERE user_id = ${userId} AND token_id = ${token.id} AND status = 'pending' AND expires_at > now()
        AND method = ${fingerprint.method} AND route = ${fingerprint.route}
        AND params = ${tx.json(fingerprint.params)} AND body_hash = ${fingerprint.bodyHash}`;
    if (existing) return { row: existing, created: false };
    const [{ count }] = await tx`
      SELECT count(*)::int AS count FROM agent_approvals WHERE user_id = ${userId} AND status = 'pending' AND expires_at > now()`;
    if (count >= APPROVAL_MAX_PENDING_PER_USER) return { code: "TOO_MANY_PENDING" };
    const [row] = await tx`
      INSERT INTO agent_approvals (id, user_id, token_kind, token_id, token_label, method, route, params, body_hash, action, expires_at)
      VALUES (${generateApprovalId()}, ${userId}, ${token.kind}, ${token.id}, ${token.label || ""}, ${fingerprint.method},
              ${fingerprint.route}, ${tx.json(fingerprint.params)}, ${fingerprint.bodyHash}, ${tx.json(action)},
              now() + make_interval(mins => ${APPROVAL_TTL_MINUTES}))
      RETURNING *`;
    return { row, created: true };
  });
}

/** Onayı tek seferde tüketir. -> { ok:true } | { ok:false, code } */
export async function consumeApproval({ userId, tokenId, id, fingerprint }) {
  return withUser(userId, async (tx) => {
    const [row] = await tx`SELECT * FROM agent_approvals WHERE id = ${id} AND user_id = ${userId} FOR UPDATE`;
    const verdict = verifyApproval(row, { userId, tokenId, fingerprint });
    if (!verdict.ok) return verdict;
    await tx`UPDATE agent_approvals SET status = 'used', used_at = now() WHERE id = ${id} AND status = 'approved'`;
    return { ok: true };
  });
}

export const getApproval = (userId, id) => withUser(userId, async (tx) =>
  (await tx`SELECT * FROM agent_approvals WHERE id = ${id} AND user_id = ${userId}`)[0] || null);

export const listApprovals = (userId, { pendingOnly }) => withUser(userId, (tx) => tx`
  SELECT * FROM agent_approvals WHERE user_id = ${userId}
    ${pendingOnly ? tx`AND status = 'pending' AND expires_at > now()` : tx``}
  ORDER BY created_at DESC LIMIT 50`);

/** pending -> approved | denied (süresi dolmamışsa). */
export async function decideApproval(userId, id, status) {
  return withUser(userId, async (tx) => {
    const rows = await tx`
      UPDATE agent_approvals SET status = ${status}, decided_at = now()
      WHERE id = ${id} AND user_id = ${userId} AND status = 'pending' AND expires_at > now() RETURNING *`;
    return rows[0] || null;
  });
}
