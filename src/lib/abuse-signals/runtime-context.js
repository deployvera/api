/**
 * Çalışma zamanı kancası için bağlam türetme (yalnız mevcut tablolar: users.created_at, deployments.created_at,
 * abuse_signal_events). Bağlam eksikse güvenli varsayılan: karantina yerine UYARI (bkz. downgradeWithoutContext).
 */
import { LEVELS } from "./rules.js";

const DAY = 86400000;

/** rows: { user_id, user_created_at, deployment_created_at, prior_abuse_events } | null */
export function contextFromRow(row, now = Date.now()) {
  if (!row || !row.user_created_at || !row.deployment_created_at) return { known: false, ctx: {} };
  const age = (v) => Math.max(0, Math.floor((now - new Date(v).getTime()) / DAY));
  const accountAgeDays = age(row.user_created_at);
  const deploymentAgeDays = age(row.deployment_created_at);
  if (!Number.isFinite(accountAgeDays) || !Number.isFinite(deploymentAgeDays)) return { known: false, ctx: {} };
  return { known: true, ctx: { accountAgeDays, deploymentAgeDays, priorAbuseEvents: Number(row.prior_abuse_events) || 0 } };
}

/** Bağlam yoksa: sinyal yalnız kaydedilir (warn), proje karantinaya alınmaz. */
export function safeLevel(level, known) {
  return known ? level : LEVELS.WARN;
}

export async function loadRuntimeContext(sql, appUuid) {
  const [row] = await sql`
    SELECT d.id AS deployment_id, d.user_id, d.name, d.coolify_app_uuid, d.coolify_resource_kind,
           u.created_at AS user_created_at, d.created_at AS deployment_created_at,
           (SELECT count(*)::int FROM abuse_signal_events e WHERE e.user_id = d.user_id) AS prior_abuse_events
    FROM deployments d JOIN users u ON u.id = d.user_id
    WHERE d.coolify_app_uuid = ${appUuid} LIMIT 1`;
  return row ?? null;
}
