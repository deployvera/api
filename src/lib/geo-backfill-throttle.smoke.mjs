// geo_list_unresolved_ips() ağır bir tarama; arka plan çözümleme en sık dakikada bir çalışmalı.
import assert from "node:assert/strict";
import { backfillMissingIpGeo, resetBackfillThrottleForTests } from "./geo-ip.js";

let queries = 0;
const db = async () => { queries += 1; return []; };
let clock = 5_000;
const now = () => clock;

resetBackfillThrottleForTests();
await backfillMissingIpGeo({ db, now });
assert.equal(queries, 1, "ilk çağrı çalışır");
await backfillMissingIpGeo({ db, now });
await backfillMissingIpGeo({ db, now });
assert.equal(queries, 1, "aralık dolmadan tekrar çağrı veritabanına gitmemeli");
clock += 59_000;
await backfillMissingIpGeo({ db, now });
assert.equal(queries, 1);
clock += 2_000;
await backfillMissingIpGeo({ db, now });
assert.equal(queries, 2, "aralık dolunca yeniden çalışır");

// uçuştaki çağrı birleşir
resetBackfillThrottleForTests();
let concurrent = 0;
const slowDb = async () => { concurrent += 1; await new Promise((r) => setTimeout(r, 5)); return []; };
await Promise.all([backfillMissingIpGeo({ db: slowDb, now }), backfillMissingIpGeo({ db: slowDb, now })]);
assert.equal(concurrent, 1);
console.log("✓ geo-backfill-throttle smoke");
process.exit(0);
