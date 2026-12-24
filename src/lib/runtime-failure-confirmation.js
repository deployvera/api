const CONFIRM_MS = 60_000;
const ROLLOUT_GRACE_MS = 120_000;

/** Confirm a persistent runtime fault across polls; never delay build failures. */
export async function runtimeFailureConfirmed(redis, deploymentId, build, reason, now = Date.now()) {
  const key = `deploy:runtime-candidate:${deploymentId}`;
  if (!reason) {
    await redis.del(key);
    return false;
  }
  const finished = Date.parse(build?.finished_at);
  if (Number.isFinite(finished) && now >= finished && now - finished < ROLLOUT_GRACE_MS) {
    await redis.del(key);
    return false;
  }
  const generation = String(build?.deployment_uuid || "runtime");
  const signature = `${generation}:${reason}`;
  const value = await redis.get(key);
  let previous;
  try { previous = JSON.parse(value); } catch { /* Restart observation on malformed state. */ }
  if (previous?.signature === signature && Number.isFinite(previous.since) && previous.since <= now) {
    await redis.expire(key, 300);
    return now - previous.since >= CONFIRM_MS;
  }
  await redis.set(key, JSON.stringify({ signature, since: now }), { EX: 300 });
  return false;
}
