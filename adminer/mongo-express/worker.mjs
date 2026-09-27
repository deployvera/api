import crypto from 'node:crypto';
import express from 'express';
import { MongoClient } from 'mongodb';
import middleware from 'mongo-express';
import defaults from './node_modules/mongo-express/config.default.js';

// One process and one database-scoped MongoDB user per browser session.
process.once('message', async ({ target, base }) => {
  let root;
  const username = `dv_browser_${crypto.randomBytes(12).toString('hex')}`;
  const password = crypto.randomBytes(32).toString('base64url');
  const uri = (user, pass, authDb) => `mongodb://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${target.host}:${target.port}/${encodeURIComponent(target.database)}?authSource=${encodeURIComponent(authDb)}`;
  const cleanup = async () => {
    try { await root?.db(target.database).command({ dropUser: username }); } catch {}
    await root?.close().catch(() => {});
    process.exit();
  };
  process.on('SIGTERM', cleanup);
  process.on('disconnect', cleanup);
  try {
    root = await MongoClient.connect(uri(target.username, target.password, 'admin'), { serverSelectionTimeoutMS: 5000 });
    await root.db(target.database).command({ createUser: username, pwd: password, roles: [{ role: 'readWrite', db: target.database }] });
    const config = {
      ...defaults,
      useBasicAuth: false, useOidcAuth: false,
      mongodb: { ...defaults.mongodb, connectionString: uri(username, password, target.database), admin: false, whitelist: [target.database], connectionOptions: { maxPoolSize: 2, serverSelectionTimeoutMS: 5000 } },
      site: { ...defaults.site, baseUrl: base, cookieKeyName: `me_${username}`, cookieSecret: crypto.randomBytes(32).toString('hex'), sessionSecret: crypto.randomBytes(32).toString('hex'), requestSizeLimit: '5mb' },
      options: { ...defaults.options, readOnly: false, confirmDelete: true, console: false, logger: { skip: () => true } },
    };
    const app = express();
    app.disable('x-powered-by');
    app.use(base, await middleware(config));
    app.use((_error, _req, res, _next) => res.status(503).send('Database unavailable. Reopen Manage from DeployVera.'));
    const server = app.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
  } catch { process.send?.({ error: true }); await cleanup(); }
});
