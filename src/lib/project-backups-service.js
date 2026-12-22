// project-backups.js iş mantığının gerçek bağımlılıklarla kurulumu (DB, Coolify, deployments.js, alan şifrelemesi).
import sql from "../config/db.js";
import { withUser } from "./db-context.js";
import { encrypt, decrypt } from "../config/crypto.js";
import * as coolify from "./coolify.js";
import { engineRowByCoolifyUuid, listBuilds as listRuntimeBuilds } from "./runtime.js";
import {
  findDeployment, listEnv, setEnvBulk, removeEnvVar, getDeploymentBuildSettings, updateDeploymentBuildSettings,
  deployRepositoryCommit, applyRuntimeEnvironment,
} from "./deployments.js";
import { makeProjectBackups, SCHEDULE_MAX_AGE_HOURS } from "./project-backups.js";

export const snapshotStore = {
  insert: async (userId, row) => (await withUser(userId, (tx) => tx`
    INSERT INTO project_config_snapshots (user_id, deployment_id, kind, commit_sha, env_count, payload_enc)
    VALUES (${userId}, ${row.deployment_id}, ${row.kind}, ${row.commit_sha}, ${row.env_count}, ${row.payload_enc})
    RETURNING id, kind, commit_sha, env_count, created_at`))[0],
  list: (userId, deploymentId) => withUser(userId, (tx) => tx`
    SELECT id, kind, commit_sha, env_count, created_at FROM project_config_snapshots
    WHERE deployment_id = ${deploymentId} ORDER BY created_at DESC LIMIT 100`),
  get: async (userId, deploymentId, id) => (await withUser(userId, (tx) => tx`
    SELECT id, payload_enc FROM project_config_snapshots WHERE id = ${id} AND deployment_id = ${deploymentId}`))[0] ?? null,
  prune: (userId, deploymentId, kind, keep) => withUser(userId, (tx) => tx`
    DELETE FROM project_config_snapshots WHERE deployment_id = ${deploymentId} AND kind = ${kind} AND id NOT IN (
      SELECT id FROM project_config_snapshots WHERE deployment_id = ${deploymentId} AND kind = ${kind} ORDER BY created_at DESC LIMIT ${keep})`),
};

export const volumeStore = {
  // Sahiplik çağırandan önce findDeployment (RLS) ile doğrulanır; işlev yalnız sunucu bağlamında çalışır.
  list: (resourceUuid) => sql`SELECT * FROM project_volume_backups(${resourceUuid})`,
  requests: (userId, deploymentId) => withUser(userId, (tx) => tx`
    SELECT id, volume, stamp, status, created_at, updated_at FROM volume_restore_requests
    WHERE deployment_id = ${deploymentId} ORDER BY created_at DESC LIMIT 20`),
  request: async (userId, row) => (await withUser(userId, (tx) => tx`
    INSERT INTO volume_restore_requests (user_id, deployment_id, volume, stamp)
    VALUES (${userId}, ${row.deployment_id}, ${row.volume}, ${row.stamp}) RETURNING id, status`))[0],
};

export const projectBackups = makeProjectBackups({
  findDeployment, listEnv, setEnvBulk, removeEnvVar,
  getBuildSettings: getDeploymentBuildSettings,
  updateBuildSettings: updateDeploymentBuildSettings,
  deployCommit: deployRepositoryCommit,
  applyRuntimeEnvironment,
  listBuilds: async (uuid) => {
    const row = await engineRowByCoolifyUuid(uuid);
    return row ? listRuntimeBuilds(row) : coolify.listApplicationDeployments(uuid);
  },
  encrypt, decrypt,
  snapshots: snapshotStore,
  volumes: volumeStore,
});

export const projectBackupTargets = () => sql`SELECT * FROM project_backup_targets(${SCHEDULE_MAX_AGE_HOURS})`;

export async function adminBackupOverview() {
  const customers = await sql`SELECT * FROM admin_backup_overview()`;
  const totals = customers.reduce((sum, row) => ({
    customers: sum.customers + 1,
    databaseBytes: sum.databaseBytes + Number(row.database_bytes || 0),
    volumeBytes: sum.volumeBytes + Number(row.volume_bytes || 0),
    databaseProblems: sum.databaseProblems + Number(row.databases_problem || 0),
    failedRestores: sum.failedRestores + Number(row.failed_restore_requests || 0),
  }), { customers: 0, databaseBytes: 0, volumeBytes: 0, databaseProblems: 0, failedRestores: 0 });
  return { customers, totals };
}
