// Only explicit, server-owned deployment_managed_resources bindings are used.
// Same-server native moves change grouping; they do not recreate data volumes.
export async function snapshotLinkedResourceMoves(provider, resources, targetEnvironmentUuid) {
  const seen = new Set();
  const plan = [];
  for (const resource of resources) {
    const uuid = resource.coolify_resource_uuid;
    const kind = resource.coolify_resource_kind;
    if (kind !== 'DATABASE' || !/^[a-zA-Z0-9_-]{6,100}$/.test(uuid) || seen.has(uuid)) {
      throw new Error('Invalid explicit linked resource binding');
    }
    seen.add(uuid);
    const current = await provider.getResource(kind, uuid);
    if (current?.uuid !== uuid || !current?.environment?.uuid) throw new Error('Linked resource environment unavailable');
    plan.push({kind, uuid, sourceEnvironmentUuid: current.environment.uuid, targetEnvironmentUuid});
  }
  return plan;
}

export async function moveLinkedResources(provider, plan = [], rollback = false) {
  for (const entry of plan) {
    const desired = rollback ? entry.sourceEnvironmentUuid : entry.targetEnvironmentUuid;
    const before = await provider.getResource(entry.kind, entry.uuid);
    if (before?.environment?.uuid === desired) continue;
    let failure;
    try { await provider.moveResource(entry.kind, entry.uuid, desired); }
    catch (error) { failure = error; }
    // A native PATCH/POST may succeed despite a lost response. Read back;
    // never replay a move or accept an unverified environment.
    const after = await provider.getResource(entry.kind, entry.uuid);
    if (after?.environment?.uuid !== desired) throw failure || new Error('Linked resource move not verified');
  }
}

export async function linkedResourceMovesVerified(provider, plan = [], rollback = false) {
  for (const entry of plan) {
    const current = await provider.getResource(entry.kind, entry.uuid);
    if (current?.environment?.uuid !== (rollback ? entry.sourceEnvironmentUuid : entry.targetEnvironmentUuid)) return false;
  }
  return true;
}
