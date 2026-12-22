import { randomUUID } from 'node:crypto';
export class ManualBuildPolicyError extends Error {
 constructor(code) { super(code); this.code = code; this.name = 'ManualBuildPolicyError'; }
}
const compareDelete = "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end";
const retain = "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('set',KEYS[1],ARGV[2],'EX',86400) else return nil end";
const terminal = new Set(['finished', 'failed', 'error', 'cancelled', 'cancelled-by-user']);
export function makeManualBuildPolicy({ redis, getBuild, isAdmin }) {
 return async (userId, create) => {
  if (await isAdmin(userId)) return create();
  // Keep slot one compatible with leases issued before the two-slot rollout.
  const base = `deploy:manual-build:${userId}`;
  let claim, key, unavailable = false;
  for (const candidate of [base, `${base}:2`]) {
   const previous = await redis.get(candidate);
   if (previous) {
    let held; try { held = JSON.parse(previous); } catch { unavailable = true; continue; }
    if (!held.build) continue;
    let build;
    try { build = await getBuild(held.build); }
    catch (error) {
     // 404: proje silinince Coolify derleme kaydını da siler; olmayan derleme sürüyor olamaz, yer boşalır.
     if (error?.status !== 404) { unavailable = true; continue; }
     build = { status: 'cancelled' };
    }
    if (!terminal.has(String(build?.status).toLowerCase())) continue;
    await redis.eval(compareDelete, { keys: [candidate], arguments: [previous] });
   }
   const token = JSON.stringify({ token: randomUUID() });
   if (await redis.set(candidate, token, { NX: true, EX: 120 }) === 'OK') { key = candidate; claim = token; break; }
  }
  if (!claim) throw new ManualBuildPolicyError(unavailable ? 'BUILD_GUARD_UNAVAILABLE' : 'BUILD_IN_PROGRESS');
  let accepted = false;
  try {
   const result = await create(); accepted = true;
   const build = result?.deployments?.find(entry => entry.deployment_uuid)?.deployment_uuid;
   if (build) await redis.eval(retain, { keys: [key], arguments: [claim, JSON.stringify({ build })] }).catch(() => {});
   else await redis.eval(compareDelete, { keys: [key], arguments: [claim] }).catch(() => {});
   return result;
  } finally {
   if (!accepted) await redis.eval(compareDelete, { keys: [key], arguments: [claim] }).catch(() => {});
  }
 };
}
