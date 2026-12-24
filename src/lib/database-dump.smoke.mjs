import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { execFileSync } from "node:child_process";
import { pgEnvFromUri, streamPostgresDump, restorePostgresFromStream } from "./database-dump.js";

// Saf birim denetimleri (veritabanı gerekmez)
assert.deepEqual(Object.keys(pgEnvFromUri("postgresql://u%40x:p%2Fw@db.internal:5433/my%20db")).sort(),
  ["PATH", "PGCONNECT_TIMEOUT", "PGDATABASE", "PGHOST", "PGPASSWORD", "PGPORT", "PGUSER"]);
assert.equal(pgEnvFromUri("postgresql://u:p%2Fw@h/d").PGPASSWORD, "p/w");
assert.throws(() => pgEnvFromUri("mysql://u:p@h/d"), { code: "DUMP_ENGINE_UNSUPPORTED" });
assert.throws(() => pgEnvFromUri("postgresql://h/"), { code: "DUMP_CONNECTION_INVALID" });

const base = process.env.DUMP_TEST_BASE; // örn. postgresql://tester@127.0.0.1:55499
if (!base) { console.log("✓ database-dump (birim; DUMP_TEST_BASE yok, entegrasyon atlandı)"); process.exit(0); }

const fakeRes = () => {
  const chunks = []; const w = new Writable({ write(c, _e, cb) { chunks.push(c); cb(); } });
  w.status = () => w; w.set = () => w; w.destroy = () => { w.destroyed = true; };
  return Object.assign(w, { chunks });
};
const res = fakeRes();
await streamPostgresDump(`${base}/src`, res);
const dump = Buffer.concat(res.chunks);
assert.equal(dump.subarray(0, 5).toString(), "PGDMP");

await restorePostgresFromStream(`${base}/dst`, Readable.from([dump]));
const count = (db) => execFileSync("psql", [`${base}/${db}`, "-tAc", "select count(*) from t"]).toString().trim();
assert.equal(count("dst"), count("src"));

// Geri yükleme üzerine yazar (clean) ve tekrar çalışabilir
await restorePostgresFromStream(`${base}/dst`, Readable.from([dump]));
assert.equal(count("dst"), count("src"));

// Bozuk veri: tek işlem olduğu için mevcut veri korunur
await assert.rejects(restorePostgresFromStream(`${base}/dst`, Readable.from([Buffer.from("PGDMPgarbage-not-a-dump")])), { code: "RESTORE_FAILED" });
assert.equal(count("dst"), count("src"));

// Düz SQL
execFileSync("psql", [`${base}/dst`, "-qc", "drop table t"]);
await restorePostgresFromStream(`${base}/dst`, Readable.from([Buffer.from("SET transaction_timeout = 0;\ncreate table t(id int); insert into t values (1),(2);")]));
assert.equal(count("dst"), "2");

// Boyut sınırı
await assert.rejects(restorePostgresFromStream(`${base}/dst`, Readable.from([Buffer.alloc(2000, 65)]), { maxBytes: 1000 }), { code: "RESTORE_TOO_LARGE" });
await assert.rejects(restorePostgresFromStream(`${base}/dst`, Readable.from([])), { code: "RESTORE_EMPTY" });
const big = fakeRes();
await assert.rejects(streamPostgresDump(`${base}/src`, big, { maxBytes: 100 }), { code: "DUMP_TOO_LARGE" });
console.log("✓ database-dump: dump, restore (custom + SQL), clean overwrite, rollback on error, size limits");
