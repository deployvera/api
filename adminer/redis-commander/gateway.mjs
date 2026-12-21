// Redis Commander gateway (yalnız loopback; Apache /redis/ yolunu buraya
// iletir). Mongo Express gateway'iyle aynı model:
//  - /redis/?ticket=… bileti Redis'ten GETDEL ile TEK KEZ tüketir,
//  - her tarayıcı oturumu için yalnız o bilete bağlı ayrı bir worker açar,
//  - opak /redis/s/<id>/ yolu ayrıca HttpOnly/Secure oturum çerezi ister,
//  - süre dolunca worker'ı öldürür (bağlantı da kapanır).
import crypto from 'node:crypto';
import http from 'node:http';
import { fork } from 'node:child_process';
import { createClient } from 'redis';
import {
  MAX_SESSIONS, MAX_SESSIONS_PER_OWNER, SESSION_COOKIE, TICKET_PREFIX, cookieRemovingHeaders, readCookie,
  redisTargetFromTicket, sameSecret, sessionIdFromPath, sessionTtlSeconds, validTicket,
} from './session-policy.mjs';

const PUBLIC_ORIGIN = process.env.DB_ADMIN_PUBLIC_ORIGIN || 'https://db.deployvera.com';
const PORT = Number(process.env.REDIS_COMMANDER_GATEWAY_PORT || 8082);
const WORKER_START_TIMEOUT_MS = 15_000;
const SWEEP_INTERVAL_MS = 5_000;
const UPSTREAM_TIMEOUT_MS = 120_000;
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  // Redis Commander satır içi olay işleyicileri ve istemci tarafı EJS
  // (new Function) kullanıyor; dış kaynak/çerçeveleme/dış bağlantı kapalı.
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

const ticketStore = createClient({
  socket: { host: process.env.REDIS_HOST, port: Number(process.env.REDIS_PORT || 6379) },
  password: process.env.REDIS_PASSWORD || undefined,
  database: Number(process.env.REDIS_DB || 0),
});
ticketStore.on('error', () => console.error('Redis management ticket store unavailable'));
await ticketStore.connect();

const ttl = sessionTtlSeconds(process.env.DB_ADMIN_SESSION_TTL_SECONDS);
const sessions = new Map();
// Root olarak çalışıyorsak worker'lar ayrıcalıksız kullanıcıyla açılır: bu
// sayede ne gateway'in ortamını (bilet deposu şifresi) ne de /run/dbadmin
// anahtarlarını okuyabilirler.
const workerIdentity = process.getuid?.() === 0 ? { uid: 65534, gid: 65534 } : {};

const fail = (res, status, text) => {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
};
const drop = (id) => {
  const session = sessions.get(id);
  sessions.delete(id);
  session?.worker.kill('SIGTERM');
};
setInterval(() => { for (const [id, s] of sessions) if (s.expires <= Date.now()) drop(id); }, SWEEP_INTERVAL_MS).unref();
const shutdown = () => { for (const id of [...sessions.keys()]) drop(id); process.exit(0); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

function dropOldestForOwner(owner) {
  if (!owner) return;
  const own = [...sessions].filter(([, s]) => s.owner === owner).sort(([, a], [, b]) => a.expires - b.expires);
  while (own.length >= MAX_SESSIONS_PER_OWNER) drop(own.shift()[0]);
}

function startWorker(id, target, base) {
  const worker = fork(new URL('./worker.mjs', import.meta.url), {
    execArgv: ['--max-old-space-size=160'],
    env: { PATH: process.env.PATH, NODE_ENV: 'production' },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    ...workerIdentity,
  });
  sessions.set(id, { worker, owner: target.owner, secret: crypto.randomBytes(32).toString('hex'), expires: Date.now() + ttl * 1000, port: null });
  worker.once('exit', () => sessions.delete(id));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { drop(id); reject(new Error('timeout')); }, WORKER_START_TIMEOUT_MS);
    worker.once('message', (data) => {
      clearTimeout(timer);
      if (Number.isInteger(data?.port)) return resolve(data.port);
      drop(id);
      reject(new Error('connection'));
    });
    worker.once('exit', () => { clearTimeout(timer); reject(new Error('exit')); });
    const { owner: _owner, ...connection } = target;
    worker.send({ target: connection, base });
  });
}

async function openSession(url, res) {
  const ticket = url.searchParams.get('ticket') || '';
  if (!validTicket(ticket)) return fail(res, 403, 'Panelden yeniden Redis Commander seçin. / Open Redis Commander from DeployVera.');
  if (sessions.size >= MAX_SESSIONS) return fail(res, 503, 'Management is busy. Please try again shortly.');
  try {
    const raw = await ticketStore.getDel(`${TICKET_PREFIX}${ticket}`);
    if (!raw) return fail(res, 403, 'Bilet kullanılmış veya süresi dolmuş. Panelden yeniden açın.');
    const target = redisTargetFromTicket(raw);
    if (!target) return fail(res, 400, 'Invalid database target.');
    dropOldestForOwner(target.owner);
    if (sessions.size >= MAX_SESSIONS) return fail(res, 503, 'Management is busy. Please try again shortly.');
    const id = crypto.randomBytes(24).toString('hex');
    const base = `/redis/s/${id}/`;
    const port = await startWorker(id, target, base);
    const session = sessions.get(id);
    if (!session) return fail(res, 503, 'Redis unavailable.');
    session.port = port;
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${session.secret}; Path=${base}; Max-Age=${ttl}; HttpOnly; Secure; SameSite=Strict`);
    res.writeHead(303, { Location: base });
    return res.end();
  } catch {
    return fail(res, 503, 'Redis yönetimi açılamadı. Panelden tekrar deneyin.');
  }
}

function proxy(req, res, id, session) {
  const upstream = http.request({
    host: '127.0.0.1', port: session.port, path: req.url, method: req.method,
    headers: cookieRemovingHeaders(req.headers),
  }, (response) => {
    const headers = { ...response.headers };
    delete headers['set-cookie'];
    res.writeHead(response.statusCode, headers);
    response.pipe(res);
  });
  upstream.setTimeout(UPSTREAM_TIMEOUT_MS, () => upstream.destroy(new Error('timeout')));
  upstream.on('error', () => fail(res, 503, 'Redis management unavailable.'));
  req.pipe(upstream);
}

http.createServer((req, res) => {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
  const url = new URL(req.url, PUBLIC_ORIGIN);
  if (url.pathname === '/redis/' && req.method === 'GET') return void openSession(url, res);
  const id = sessionIdFromPath(url.pathname);
  const session = id ? sessions.get(id) : null;
  const supplied = readCookie(req.headers.cookie, SESSION_COOKIE);
  if (!session?.port || session.expires <= Date.now() || !sameSecret(supplied, session.secret)) {
    return fail(res, 403, 'Oturum sona erdi. Panelden yeniden Redis Commander seçin.');
  }
  if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin !== PUBLIC_ORIGIN) return fail(res, 403, 'Invalid origin.');
  return proxy(req, res, id, session);
}).listen(PORT, '127.0.0.1');
