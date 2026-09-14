import sql from "../config/db.js";

export async function recordBuildTrigger(applicationUuid, result, source) {
  const builds = (result?.deployments || []).filter((entry) => entry.deployment_uuid);
  if (!builds.length) return;
  await sql`
    INSERT INTO build_trigger_sources ${sql(builds.map((entry) => ({
      application_uuid: applicationUuid,
      build_uuid: entry.deployment_uuid,
      source,
    })))}
    ON CONFLICT DO NOTHING
  `;
}

/** Caller has already verified ownership of applicationUuid. */
export async function buildTriggerSources(applicationUuid, buildUuids) {
  if (!buildUuids.length) return new Map();
  const rows = await sql`
    SELECT build_uuid, source FROM build_trigger_sources
    WHERE application_uuid = ${applicationUuid} AND build_uuid IN ${sql(buildUuids)}
  `;
  return new Map(rows.map((row) => [row.build_uuid, row.source]));
}
