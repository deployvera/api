// Redis Commander gateway + worker uçtan uca testi. Docker gerekmez: bilet
// deposu ve hedef Redis, test-redis-server.mjs'deki RESP taklitleridir.
// Çalıştırma: (adminer/redis-commander içinde, npm ci sonrası) node integration.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { startTestRedis } from './test-redis-server.mjs';

const ORIGIN = 'https://db.deployvera.com';
const GATEWAY_PORT = 18082;
const TTL_SECONDS = 6;
const base = `http://127.0.0.1:${GATEWAY_PORT}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (check, timeoutMs, label) => {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) { if (await check()) return; await sleep(200); }
  assert.fail(label);
};

const store = await startTestRedis();
const target = await startTestRedis({ username: 'default', password: 'target-secret' });
const decoy = await startTestRedis();
target.state.data.set('app:greeting', 'hello');
const gateway = spawn(process.execPath, ['gateway.mjs'], {
  cwd: new URL('.', import.meta.url),
  env: {
    PATH: process.env.PATH, REDIS_HOST: '127.0.0.1', REDIS_PORT: String(store.port),
    REDIS_COMMANDER_GATEWAY_PORT: String(GATEWAY_PORT), DB_ADMIN_SESSION_TTL_SECONDS: String(TTL_SECONDS),
  },
  stdio: ['ignore', 'ignore', 'inherit'],
});
const ticketFor = (payload) => {
  const ticket = crypto.randomBytes(32).toString('base64url');
  store.state.data.set(`redisadmin:ticket:${ticket}`, JSON.stringify(payload));
  return ticket;
};

try {
  await waitFor(async () => (await fetch(`${base}/redis/`).catch(() => null))?.status === 403, 5000, 'gateway did not start');

  assert.equal((await fetch(`${base}/redis/?ticket=short`)).status, 403, 'malformed ticket');
  assert.equal((await fetch(`${base}/redis/?ticket=${crypto.randomBytes(32).toString('base64url')}`)).status, 403, 'unknown ticket');
  const forged = ticketFor({ host: '10.0.0.5', port: 6379, password: 'x' });
  assert.equal((await fetch(`${base}/redis/?ticket=${forged}`)).status, 400, 'ticket host must be a container name');

  const ticket = ticketFor({ host: 'localhost', port: target.port, username: 'default', password: 'target-secret', db: 0 });
  const entry = await fetch(`${base}/redis/?ticket=${ticket}`, { redirect: 'manual' });
  assert.equal(entry.status, 303, await entry.clone().text());
  assert.equal(store.state.data.has(`redisadmin:ticket:${ticket}`), false, 'ticket consumed');
  assert.equal((await fetch(`${base}/redis/?ticket=${ticket}`)).status, 403, 'ticket replay');
  const path = entry.headers.get('location');
  assert.match(path, /^\/redis\/s\/[a-f0-9]{48}\/$/);
  const setCookie = entry.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly; Secure; SameSite=Strict/);
  assert.match(setCookie, new RegExp(`Path=${path}`));
  const cookie = setCookie.split(';')[0];
  assert.deepEqual(target.state.auths, [['default', 'target-secret']], 'worker authenticates with the ticket credentials only');

  assert.equal((await fetch(base + path)).status, 403, 'missing cookie');
  assert.equal((await fetch(base + path, { headers: { cookie: 'dv_redis=' + 'a'.repeat(64) } })).status, 403, 'wrong cookie');
  const otherPath = path.replace(/s\/[a-f0-9]+\//, `s/${'b'.repeat(48)}/`);
  assert.equal((await fetch(base + otherPath, { headers: { cookie } })).status, 403, 'unknown session id');

  const page = await fetch(base + path, { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const html = await page.text();
  assert.match(html, /Redis Commander/);
  assert.doesNotMatch(html, /href="#addServerModal"><b/, 'Add Server menu removed by harden.mjs');
  assert.doesNotMatch(html, /target-secret/);
  for (const asset of ['json-viewer/jquery.json-viewer.js', 'jstree/jstree.js', 'scripts/redisCommander.js']) {
    assert.equal((await fetch(base + path + asset, { headers: { cookie } })).status, 200, `UI asset ${asset}`);
  }
  const signin = await fetch(`${base}${path}signin`, { method: 'POST', headers: { cookie, origin: ORIGIN } });
  assert.equal((await signin.json()).ok, true, 'UI bootstrap token is issued inside the gateway session');

  const list = await (await fetch(`${base}${path}connections`, { headers: { cookie } })).json();
  assert.equal(list.connections.length, 1, 'exactly one connection');
  assert.equal(list.connections[0].options.host, 'localhost');
  assert.equal(list.connections[0].options.port, target.port);
  assert.doesNotMatch(JSON.stringify(list), /target-secret/);
  const connectionId = list.connections[0].conId;
  const keys = await (await fetch(`${base}${path}apiv2/keys/${encodeURIComponent(connectionId)}/app:*`, { headers: { cookie } })).text();
  assert.match(keys, /app:greeting/, 'keys are read through SCAN on the pinned connection');

  const login = { hostname: 'localhost', port: String(decoy.port), password: '', dbIndex: '0', label: 'other' };
  for (const suffix of ['login', 'LOGIN', 'login/', 'login/detectDb', '%6cogin', '/login', 'logout/x', 'Logout/R:localhost']) {
    const response = await fetch(`${base}${path}${suffix}`, {
      method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(login),
    });
    assert.equal(response.status, 403, `connection management blocked: ${suffix}`);
  }
  assert.equal(decoy.state.connections, 0, 'no connection to any other Redis');
  assert.equal((await fetch(`${base}${path}apiv2/key/${encodeURIComponent(connectionId)}/x`, {
    method: 'POST', headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}',
  })).status, 403, 'cross-site mutation');

  const owner = 'c'.repeat(32);
  const opened = [];
  for (let i = 0; i < 4; i++) {
    const t = ticketFor({ host: 'localhost', port: target.port, password: 'target-secret', owner });
    const response = await fetch(`${base}/redis/?ticket=${t}`, { redirect: 'manual' });
    assert.equal(response.status, 303);
    opened.push([response.headers.get('location'), response.headers.get('set-cookie').split(';')[0]]);
  }
  assert.equal((await fetch(base + opened[0][0], { headers: { cookie: opened[0][1] } })).status, 403, 'per-account cap closes the oldest session');
  assert.equal((await fetch(base + opened[3][0], { headers: { cookie: opened[3][1] } })).status, 200);
  assert.equal((await fetch(base + path, { headers: { cookie } })).status, 200, 'other accounts are unaffected');

  await sleep((TTL_SECONDS + 1) * 1000);
  assert.equal((await fetch(base + path, { headers: { cookie } })).status, 403, 'expired session');
  await waitFor(() => target.state.active === 0, 15000, 'worker and its Redis connection stop after expiry');
  assert.equal(decoy.state.connections, 0);
  console.log('PASS: Redis Commander opens one pinned connection; malformed/unknown/forged/replayed tickets, missing/wrong cookie, connection management, cross-site mutation and expiry denied; per-account cap enforced; worker stopped after expiry.');
} finally {
  gateway.kill();
  await sleep(300);
  await Promise.all([store.close(), target.close(), decoy.close()]);
}
