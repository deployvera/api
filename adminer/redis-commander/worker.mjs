// Tek tarayıcı oturumu = tek süreç = tek Redis bağlantısı. Hedef yalnız
// gateway'den IPC ile gelir (komut satırı/ortam değişkeni değil). Redis
// Commander'ın bağlantı ekleme/çıkarma ve kendi giriş uçları kapalı; config
// dosyasına hiçbir şey yazılmaz (noSave). Yalnız 127.0.0.1'e bağlanır.
import { createRequire } from 'node:module';
import path from 'node:path';
import { isBlockedPath } from './session-policy.mjs';

const require = createRequire(import.meta.url);
const root = path.dirname(require.resolve('redis-commander/package.json'));
const fromCommander = (name) => require(require.resolve(name, { paths: [root] }));
const READY_TIMEOUT_MS = 10_000;
const SCAN_COUNT = 200;

function configure(prefix) {
  process.env.NODE_CONFIG_DIR = path.join(root, 'config');
  process.env.SUPPRESS_NO_CONFIG_WARNING = 'true';
  process.env.ALLOW_CONFIG_MUTATIONS = 'true';
  process.env.NODE_CONFIG = JSON.stringify({
    noSave: true,
    noLogData: true,
    ui: { locked: true },
    redis: { readOnly: false, useScan: true, scanCount: SCAN_COUNT, defaultLabel: 'DeployVera Redis' },
    server: {
      address: '127.0.0.1', port: 0, urlPrefix: prefix, trustProxy: false,
      httpAuth: { username: '', password: '', passwordHash: '', jwtSecret: '' },
    },
    sso: { enabled: false },
    connections: [],
  });
}

// Upstream CLI'daki gibi KEYS yerine SCAN: büyük veritabanlarını kilitlemez.
function useScanForKeys(Redis) {
  Object.defineProperty(Redis.prototype, 'keys', {
    configurable: true,
    value(pattern, callback) {
      const result = (async () => {
        const keys = [];
        let cursor = '0';
        do {
          const [next, batch] = await this.scan(cursor, 'MATCH', pattern, 'COUNT', SCAN_COUNT);
          keys.push(...batch);
          cursor = String(next);
        } while (cursor !== '0');
        return keys;
      })();
      if (typeof callback !== 'function') return result;
      result.then((keys) => callback(null, keys), (error) => callback(error));
      return undefined;
    },
  });
}

function connect(target) {
  const utils = require('redis-commander/lib/util');
  const connections = require('redis-commander/lib/connections').setConnectionList([]);
  const client = utils.createRedisClient({
    host: target.host, port: target.port, username: target.username, password: target.password,
    dbIndex: target.db, label: 'DeployVera Redis',
  });
  connections.push(client);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), READY_TIMEOUT_MS);
    connections.setUpConnection(client,
      (error) => { clearTimeout(timer); reject(error); },
      () => { clearTimeout(timer); resolve({ client, connections }); });
  });
}

function serve(connections, prefix) {
  const express = fromCommander('express');
  const commander = require('redis-commander/lib/app')(connections);
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    if (!req.path.startsWith(`${prefix}/`)) return res.status(404).end();
    if (isBlockedPath(req.path.slice(prefix.length))) {
      return res.status(403).type('text/plain').send('Connection management is disabled.');
    }
    return next();
  });
  app.use(commander);
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

process.once('message', async ({ target, base }) => {
  let client;
  const stop = () => { try { client?.disconnect(); } finally { process.exit(0); } };
  process.on('SIGTERM', stop);
  process.on('disconnect', stop);
  try {
    const prefix = String(base).replace(/\/+$/, '');
    configure(prefix);
    useScanForKeys(fromCommander('ioredis'));
    const connected = await connect(target);
    client = connected.client;
    process.send({ port: await serve(connected.connections, prefix) });
  } catch {
    process.send?.({ error: true });
    stop();
  }
});
