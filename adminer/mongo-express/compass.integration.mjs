// Disposable MongoDB: localhost:27019 testadmin/test-only; Redis: localhost:6389.
// Supply test certificate directory with tls.pem (private key + certificate), cert.pem (CA).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createClient } from 'redis';
import { MongoClient } from 'mongodb';
import { startCompass } from './compass.mjs';
const certDir = process.env.TEST_TLS_DIR || '/tmp/dv-compass-tls';
const redis = createClient({ url: process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6389' }); await redis.connect();
const stop = await startCompass(redis, { certDir, hostname: 'localhost', firstPort: 27200, ttl: 2500 });
const target = { host: 'localhost', port: 27019, database: 'compass_test', username: 'testadmin', password: 'test-only' };
async function job(action, key = 'test:db', ip = '127.0.0.1') {
  const id = crypto.randomBytes(16).toString('hex');
  await redis.set(`compass:request:${id}`, JSON.stringify({ action, key, ip, target }), { EX: 15 });
  await redis.lPush('compass:queue', id);
  for (let i = 0; i < 100; i++) { const r = await redis.getDel(`compass:response:${id}`); if (r) return JSON.parse(r); await new Promise(r => setTimeout(r, 50)); }
  throw new Error('timed out');
}
const opts = { tlsCAFile: `${certDir}/cert.pem`, family: 4, serverSelectionTimeoutMS: 500, socketTimeoutMS: 500, maxPoolSize: 1 };
let client;
try {
  let r = await job('open'); assert.ok(r.uri, JSON.stringify(r));
  client = await MongoClient.connect(r.uri, opts);
  const items = client.db('compass_test').collection('items');
  const inserted = await items.insertOne({ test: true });
  await items.updateOne({ _id: inserted.insertedId }, { $set: { changed: true } });
  assert.equal((await items.findOne({ _id: inserted.insertedId })).changed, true);
  await items.deleteOne({ _id: inserted.insertedId });
  await assert.rejects(client.db('other_database').collection('items').findOne({}), /authorized/);
  assert.equal((await job('close')).closed, true);
  await assert.rejects(items.findOne({})); await client.close();
  r = await job('open', 'test:wrong-ip', '127.0.0.2');
  await assert.rejects(MongoClient.connect(r.uri, opts)); await job('close', 'test:wrong-ip');
  r = await job('open'); client = await MongoClient.connect(r.uri, opts);
  await new Promise(resolve => setTimeout(resolve, 2800));
  await assert.rejects(client.db('compass_test').command({ ping: 1 }));
  assert.equal((await job('status')).active, false);
  console.log('PASS: TLS certificate verified; CRUD works; other DB and wrong IP denied; revoke and expiry disconnect existing clients.');
} finally { await client?.close(); await stop(); await redis.quit(); }
