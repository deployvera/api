import crypto from 'node:crypto';
import net from 'node:net';
import redis from '../config/redis.js';
import { managedMongoTarget, findOwn } from './managed-databases.js';

export async function compassSession(userId, databaseId, action, ip) {
  const target = action === "open" ? await managedMongoTarget(userId, databaseId) : (await findOwn(userId, databaseId), null);
  if (!await redis.get('compass:ready')) throw new Error('COMPASS_UNAVAILABLE');
  ip = ip?.replace(/^::ffff:/, '');
  if (action === 'open' && !net.isIP(ip)) throw new Error('COMPASS_UNAVAILABLE');
  const id = crypto.randomBytes(24).toString('hex');
  await redis.set(`compass:request:${id}`, JSON.stringify({ key: `${userId}:${databaseId}`, action, ip, target: target ? { ...target, database: target.databaseName } : null }), { EX: 15 });
  await redis.lPush('compass:queue', id);
  for (let attempt = 0; attempt < 120; attempt++) {
    const raw = await redis.getDel(`compass:response:${id}`);
    if (raw) { const result = JSON.parse(raw); if (result.error) throw new Error(result.error); return result; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await redis.del(`compass:request:${id}`);
  await redis.lRem("compass:queue", 0, id);
  throw new Error('COMPASS_UNAVAILABLE');
}
