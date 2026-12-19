import assert from "node:assert/strict";
import {
  shouldSendAdminAlert, alertDedupeKey, normalizeAlertServiceId, ALERT_GLOBAL_MAX_PER_HOUR, resetAdminAlertStateForTests, alertWindowSeconds,
} from "./admin-alert-dedupe.js";

const SVC = "6f1c1a52-3b0e-4e0f-9a52-8f7f1c2d3e4a";
const mkRedis = () => {
  const store = new Map(); const counters = new Map();
  return {
    store, counters,
    async set(key, _v, opts) { if (opts?.NX && store.has(key)) return null; store.set(key, opts?.EX); return "OK"; },
    async incr(key) { const n = (counters.get(key) ?? 0) + 1; counters.set(key, n); return n; },
    async expire() { return 1; },
  };
};

// UUID dışı / istemci kontrollü hizmet kimlikleri tek anahtara iner
assert.equal(normalizeAlertServiceId(SVC), SVC);
assert.equal(normalizeAlertServiceId(SVC.toUpperCase()), SVC);
for (const bad of ["x1", "'; DROP", "../..", "a".repeat(5000), undefined, null, "", 7]) assert.equal(normalizeAlertServiceId(bad), "-");
assert.equal(alertDedupeKey("DEPLOY_FAILED", "rastgele-1"), alertDedupeKey("DEPLOY_FAILED", "rastgele-2"));
assert.notEqual(alertDedupeKey("DEPLOY_FAILED", SVC), alertDedupeKey("DEPLOY_FAILED", "rastgele-1"));

// Saldırgan her istekte farklı serviceId gönderse bile aynı kod için pencerede tek e-posta
{
  resetAdminAlertStateForTests();
  const redis = mkRedis();
  let sent = 0;
  for (let i = 0; i < 50; i += 1) if (await shouldSendAdminAlert(redis, "SOME_5XX_CODE", `attacker-${i}`)) sent += 1;
  assert.equal(sent, 1);
}
// Aynı kod + aynı hizmet: pencere içinde ikinci kez gönderilmez
{
  resetAdminAlertStateForTests();
  const redis = mkRedis();
  assert.equal(await shouldSendAdminAlert(redis, "DEPLOY_FAILED", SVC), true);
  assert.equal(await shouldSendAdminAlert(redis, "DEPLOY_FAILED", SVC), false);
}
// Toplu saatlik üst sınır: çok sayıda farklı kod gelse bile en çok ALERT_GLOBAL_MAX_PER_HOUR e-posta
{
  resetAdminAlertStateForTests();
  const redis = mkRedis();
  let sent = 0;
  for (let i = 0; i < ALERT_GLOBAL_MAX_PER_HOUR + 15; i += 1) if (await shouldSendAdminAlert(redis, `CODE_${i}`, SVC)) sent += 1;
  assert.equal(sent, ALERT_GLOBAL_MAX_PER_HOUR);
}
// Redis yokken süreç içi yedek de hem tekilleştirir hem toplu sınırı uygular
{
  resetAdminAlertStateForTests();
  const broken = { async set() { throw new Error("down") } };
  const t = 10_000;
  assert.equal(await shouldSendAdminAlert(broken, "X", SVC, { now: () => t }), true);
  assert.equal(await shouldSendAdminAlert(broken, "X", SVC, { now: () => t + 1 }), false);
  let sent = 1;
  for (let i = 0; i < 40; i += 1) if (await shouldSendAdminAlert(broken, `Y_${i}`, SVC, { now: () => t + 2 })) sent += 1;
  assert.equal(sent, ALERT_GLOBAL_MAX_PER_HOUR);
  // saat dolunca sayaç yenilenir
  assert.equal(await shouldSendAdminAlert(broken, "Z", SVC, { now: () => t + 3_700_000 }), true);
}
// Veritabanı yedek uyarıları: günde tek e-posta; dış depo ayarı platform geneli tek anahtar.
assert.equal(alertWindowSeconds("DATABASE_BACKUP_FAILING"), 86400);
assert.equal(alertDedupeKey("DATABASE_BACKUP_OFFSITE_NOT_CONFIGURED", SVC), "admin-alert:DATABASE_BACKUP_OFFSITE_NOT_CONFIGURED:*");
assert.notEqual(alertDedupeKey("DATABASE_BACKUP_FAILING", SVC), alertDedupeKey("DATABASE_BACKUP_STALE", SVC));
console.log("admin-alert-dedupe smoke passed");
