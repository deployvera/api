import crypto from 'node:crypto';
import tls from 'node:tls';
import net from 'node:net';
import { readFileSync, existsSync } from 'node:fs';
import { MongoClient } from 'mongodb';

const normalize = ip => ip?.replace(/^::ffff:/, '');
export async function startCompass(redis, options = {}) {
  const certDir = options.certDir || process.env.COMPASS_TLS_DIR;
  if (!certDir || !existsSync(`${certDir}/tls.pem`)) return; // Explicitly enabled only after TLS and port mappings are provisioned.
  const initialPem = readFileSync(`${certDir}/tls.pem`);
  tls.createSecureContext({ key: initialPem, cert: initialPem });
  const hostname = options.hostname || 'db.deployvera.com';
  const firstPort = options.firstPort || 27100;
  const ttl = options.ttl || 1800_000;
  const sessions = new Map();
  const sockets = new Set();
  let healthy = false, stopped = false;
  const close = async key => {
    const s = sessions.get(key);
    if (!s) return;
    sessions.delete(key);
    clearTimeout(s.timer);
    s.server?.close();
    for (const socket of s.sockets) socket.destroy();
    try { await s.root.db(s.target.database).command({ dropUser: s.username }); }
    catch { console.error('Compass temporary user cleanup failed'); }
    await s.root.close().catch(() => {});
  };
  const create = async job => {
    const { target, ip, key } = job;
    if (!net.isIP(ip) || !/^[a-zA-Z0-9_-]+$/.test(target?.host) || !target.database || !target.username || !target.password) throw new Error('invalid target');
    await close(key);
    if (sessions.size >= 10) throw new Error('capacity');
    const used = new Set([...sessions.values()].map(s => s.port));
    const port = Array.from({ length: 10 }, (_, i) => firstPort + i).find(p => !used.has(p));
    const username = `dv_compass_${crypto.randomBytes(12).toString('hex')}`;
    const password = crypto.randomBytes(32).toString('base64url');
    const root = await MongoClient.connect(`mongodb://${encodeURIComponent(target.username)}:${encodeURIComponent(target.password)}@${target.host}:${target.port}/${encodeURIComponent(target.database)}?authSource=admin`, { serverSelectionTimeoutMS: 5000, maxPoolSize: 1, socketTimeoutMS: 5000 });
    const s = { root, target, username, port, sockets: new Set(), expiresAt: Date.now() + ttl };
    sessions.set(key, s);
    try {
      await root.db(target.database).command({ createUser: username, pwd: password, roles: [{ role: 'readWrite', db: target.database }] });
      const pem = readFileSync(`${certDir}/tls.pem`);
      s.server = tls.createServer({ key: pem, cert: pem, minVersion: 'TLSv1.2', handshakeTimeout: 5000 }, client => {
        if (!healthy || Date.now() >= s.expiresAt || normalize(client.remoteAddress) !== normalize(ip) || s.sockets.size >= 40) return client.destroy();
        const upstream = net.connect(target.port, target.host);
        s.sockets.add(client); s.sockets.add(upstream);
        const end = () => { client.destroy(); upstream.destroy(); s.sockets.delete(client); s.sockets.delete(upstream); };
        client.on('error', end); upstream.on('error', end);
        client.on('close', end); upstream.on('close', end);
        upstream.setTimeout(120_000, end); client.setTimeout(120_000, end);
        client.pipe(upstream); upstream.pipe(client);
      });
      s.server.on('connection', socket => {
        if (!healthy || normalize(socket.remoteAddress) !== normalize(ip) || sockets.size >= 200) return socket.destroy();
        sockets.add(socket); s.sockets.add(socket);
        socket.on('error', () => socket.destroy());
        socket.on('close', () => { sockets.delete(socket); s.sockets.delete(socket); });
      });
      s.server.on('tlsClientError', () => {});
      await new Promise((resolve, reject) => { s.server.once('error', reject); s.server.listen(port, '0.0.0.0', resolve); });
      s.timer = setTimeout(() => void close(key), Math.max(0, s.expiresAt - Date.now()));
      return { uri: `mongodb://${username}:${password}@${hostname}:${port}/${encodeURIComponent(target.database)}?authSource=${encodeURIComponent(target.database)}&tls=true&directConnection=true`, expiresAt: new Date(s.expiresAt).toISOString(), ip };
    } catch (error) { await close(key); throw error; }
  };
  const heartbeat = async () => {
    try { await redis.set('compass:ready', '1', { EX: 10 }); healthy = true; }
    catch { healthy = false; for (const socket of sockets) socket.destroy(); await Promise.all([...sessions.keys()].map(close)); }
  };
  await heartbeat();
  const timer = setInterval(heartbeat, 3000);
  const queue = redis.duplicate(); await queue.connect(); queue.on('error', () => {});
  const run = async () => {
    while (!stopped) {
      try {
        const next = await queue.brPop('compass:queue', 1);
        if (!next) continue;
        const raw = await redis.getDel(`compass:request:${next.element}`);
        if (!raw) continue;
        const job = JSON.parse(raw);
        let result;
        try {
          if (job.action === 'open') result = await create(job);
          else if (job.action === 'close') { await close(job.key); result = { closed: true }; }
          else result = { active: sessions.has(job.key), expiresAt: sessions.has(job.key) ? new Date(sessions.get(job.key).expiresAt).toISOString() : null };
        } catch { result = { error: 'COMPASS_UNAVAILABLE' }; }
        await redis.set(`compass:response:${next.element}`, JSON.stringify(result), { EX: 20 });
      } catch { healthy = false; await new Promise(r => setTimeout(r, 1000)); }
    }
  };
  void run();
  return async () => { stopped = true; healthy = false; clearInterval(timer); await Promise.all([...sessions.keys()].map(close)); await queue.disconnect(); };
}
