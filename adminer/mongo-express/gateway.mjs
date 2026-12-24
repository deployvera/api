import { startCompass } from './compass.mjs';
import crypto from 'node:crypto';
import http from 'node:http';
import { fork } from 'node:child_process';
import { createClient } from 'redis';

const redis = createClient({ socket: { host: process.env.REDIS_HOST, port: Number(process.env.REDIS_PORT || 6379) }, password: process.env.REDIS_PASSWORD || undefined, database: Number(process.env.REDIS_DB || 0) });
redis.on('error', () => console.error('Mongo management ticket store unavailable'));
await redis.connect();
const stopCompass = await startCompass(redis);
const sessions = new Map();
const ttl = Math.min(1800, Number(process.env.DB_ADMIN_SESSION_TTL_SECONDS || 1800));
const fail = (res, status, text) => { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(text); };
const drop = (id) => { const session = sessions.get(id); sessions.delete(id); session?.worker.kill(); };
setInterval(() => { for (const [id, s] of sessions) if (s.expires <= Date.now()) drop(id); }, 10000).unref();
process.on('SIGTERM', async () => { for (const id of sessions.keys()) drop(id); await stopCompass?.(); process.exit(); });

http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'same-origin'); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('X-Content-Type-Options', 'nosniff');
  const url = new URL(req.url, 'https://db.deployvera.com');
  if (url.pathname === '/mongo/' && req.method === 'GET') {
    const ticket = url.searchParams.get('ticket') || '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) return fail(res, 403, 'Panelden yeniden Yönet seçin. / Open Manage from DeployVera.');
    if (sessions.size >= 10) return fail(res, 503, 'Management is busy. Please try again shortly.');
    try {
      const raw = await redis.getDel(`mongoadmin:ticket:${ticket}`);
      if (!raw) return fail(res, 403, 'Bilet kullanılmış veya süresi dolmuş. Panelden yeniden Yönet seçin.');
      if (sessions.size >= 10) return fail(res, 503, "Management is busy. Please try again shortly.");
      const target = JSON.parse(raw);
      if (!/^[a-zA-Z0-9_-]+$/.test(target.host) || !target.database || !target.username || !target.password) return fail(res, 400, 'Invalid database target.');
      const id = crypto.randomBytes(24).toString('hex');
      const secret = crypto.randomBytes(32).toString('hex');
      const base = `/mongo/s/${id}/`;
      const worker = fork(new URL('./worker.mjs', import.meta.url), { execArgv: ['--max-old-space-size=192'], env: { PATH: process.env.PATH, NODE_ENV: 'production' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      sessions.set(id, { worker, secret, expires: Date.now() + ttl * 1000, port: null });
      worker.once('exit', () => sessions.delete(id));
      const port = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { drop(id); reject(new Error('timeout')); }, 15000);
        worker.once('message', (data) => { clearTimeout(timer); data.port ? resolve(data.port) : reject(new Error('connection')); });
        worker.once('exit', () => { clearTimeout(timer); reject(new Error('exit')); });
        worker.send({ target, base });
      });
      const session = sessions.get(id);
      if (!session) return fail(res, 503, 'Database unavailable.');
      session.port = port;
      res.setHeader('Set-Cookie', `dv_mongo=${secret}; Path=${base}; Max-Age=${ttl}; HttpOnly; Secure; SameSite=Strict`);
      res.writeHead(303, { Location: base }); return res.end();
    } catch { return fail(res, 503, 'MongoDB yönetimi açılamadı. Panelden tekrar deneyin.'); }
  }
  const id = url.pathname.match(/^\/mongo\/s\/([a-f0-9]{48})\//)?.[1];
  const session = sessions.get(id);
  const supplied = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith('dv_mongo='))?.slice(9);
  if (!session?.port || session.expires <= Date.now() || supplied !== session.secret) return fail(res, 403, 'Oturum sona erdi. Panelden yeniden Yönet seçin.');
  if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin !== 'https://db.deployvera.com') return fail(res, 403, 'Invalid origin.');
  const upstream = http.request({ host: '127.0.0.1', port: session.port, path: req.url, method: req.method, headers: req.headers }, (response) => {
    const headers = { ...response.headers, 'cache-control': 'no-store', 'referrer-policy': 'same-origin', 'x-frame-options': 'DENY' };
    if (headers['set-cookie']) headers['set-cookie'] = headers['set-cookie'].map(cookie => cookie.replace(/;\s*Path=[^;]*/i, `; Path=/mongo/s/${id}/`) + '; Secure; SameSite=Strict');
    res.writeHead(response.statusCode, headers); response.pipe(res);
  });
  upstream.on('error', () => { if (!res.headersSent) fail(res, 503, 'Database management unavailable.'); else res.end(); });
  req.pipe(upstream);
}).listen(8081, '127.0.0.1');
