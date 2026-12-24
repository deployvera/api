import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createSentinelMetrics, customerRowsToRecords, adminRowsToRecords, SENTINEL_STALE_MS } from './sentinel-metrics.js';
import { buildResourceUsageReport, buildCustomerResourceReport } from './resource-usage.js';
import { buildHelperResourceReport, makeBuildResourceUsage } from './build-resource-usage.js';
import { resourceMonitorFailure } from './resource-monitor-error.js';
import { alertDedupeKey } from './admin-alert-dedupe.js';

// Rapor bayatlığı Date.now() ile ölçülür; sabit tarih zamanla bayatlar, bu yüzden "şimdi" gerçek saattir.
const now = Math.floor(Date.now() / 60_000) * 60_000;
const at = (minutesAgo) => new Date(now - minutesAgo * 60_000);
const inventory = [
  { resource_id: 'app', user_id: 'owner1', user_email: 'o@example.invalid', provider_uuid: 'abcdef123', provider_aliases: ['candidate123'], name: 'app', service_id: 'service', resource_kind: 'APPLICATION', status: 'LIVE' },
  { resource_id: 'db', user_id: 'owner2', user_email: 'p@example.invalid', provider_uuid: 'database123', provider_aliases: [], name: 'db', service_id: 'other-service' },
];

// Sahte DB katmanı: SQL fonksiyon adına göre satır döner; çağrılar kaydedilir.
function fakeDb({ customerRows, adminRows, containerRows } = {}) {
  const calls = [];
  const db = async (strings, ...values) => {
    const text = strings.join('?');
    calls.push({ text, values });
    if (text.includes('sentinel_admin_samples')) return adminRows(values);
    if (text.includes('customer_resource_samples')) return customerRows(values);
    if (text.includes('sentinel_container_samples')) return containerRows(values);
    throw new Error('beklenmeyen sorgu');
  };
  return { db, calls, withUserImpl: async (userId, fn) => fn(db) };
}

// --- Müşteri: kova başına >=1 satır; aynı bucket'taki iki konteyner toplanır (resource-usage.js eşleştirir).
const customerRows = ([, hours]) => {
  const buckets = hours === 6 ? [3, 2, 1, 0] : [60, 40, 20, 0];
  return buckets.flatMap((m, index) => [
    { bucket_at: at(m), host_cpus: 4, container_name: 'abcdef123-old', cpu_percent: String(10 + index), memory_mb: '100.0' },
    { bucket_at: at(m), host_cpus: 4, container_name: 'abcdef123-new', cpu_percent: '5', memory_mb: '50.5' },
  ]);
};
const f = fakeDb({ customerRows });
const metrics = createSentinelMetrics({ db: f.db, withUserImpl: f.withUserImpl, now: () => now });
const data = await metrics.loadCustomerUsage('owner1', '24h');
assert.equal(data.range, '24h'); assert.equal(data.intervalMinutes, 20);
assert.equal(data.system.info.t, 4);
assert.equal(data.history.length, 4); assert.equal(data.latest.created, at(0).toISOString());
assert.deepEqual(data.latest.stats.map((s) => s.n).sort(), ['abcdef123-new', 'abcdef123-old']);
assert.deepEqual(f.calls.map((c) => c.values.slice(1)), [[6, 1], [24, 20]], 'önce son 6 saat/1 dk, sonra aralık kovaları');
const report = buildCustomerResourceReport(data, inventory, [{ id: 'service', user_id: 'owner1', label: 'x', cpu_limit: '2', memory_mb: 4096, status: 'ACTIVE' }], 'owner1');
// Eski Beszel biçimiyle aynı alanlar (panel sözleşmesi)
assert.deepEqual(Object.keys(report).sort(), ['cpuCount', 'intervalMinutes', 'latestAt', 'range', 'resources', 'services', 'stale']);
assert.deepEqual(Object.keys(report.resources[0]).sort(), ['averageCpuPercent', 'averageMemoryMb', 'current', 'id', 'kind', 'name', 'peakCpuPercent', 'peakMemoryMb', 'serviceId', 'status', 'timeline']);
assert.equal(report.cpuCount, 4); assert.equal(report.stale, false);
assert.equal(report.resources[0].current.cpuPercent, 5 + 13); assert.equal(report.resources[0].current.memoryMb, 150.5);
assert.equal(report.resources.length, 1); assert.deepEqual(Object.keys(report.resources[0].current).sort(), ['at', 'cpuPercent', 'memoryMb']);
assert.ok(!JSON.stringify(report).includes('database123'));

// 1h aralığı tek okumadan türetilir (ikinci sorgu yok); önbellek aynı anahtarda sorguyu tekrarlamaz.
const f2 = fakeDb({ customerRows });
const m2 = createSentinelMetrics({ db: f2.db, withUserImpl: f2.withUserImpl, now: () => now });
const hourly = await m2.loadCustomerUsage('owner1', '1h'); await m2.loadCustomerUsage('owner1', '1h');
assert.equal(f2.calls.length, 1); assert.equal(hourly.intervalMinutes, 1); assert.equal(hourly.history.length, 4);

// --- Veri yok -> RESOURCE_MONITOR_UNAVAILABLE / NO_RECENT_DATA; geçersiz aralık -> RESOURCE_RANGE_INVALID
const empty = fakeDb({ customerRows: () => [], adminRows: () => [] });
const m3 = createSentinelMetrics({ db: empty.db, withUserImpl: empty.withUserImpl, now: () => now });
await assert.rejects(m3.loadCustomerUsage('owner1', '24h'), (e) => e.code === 'RESOURCE_MONITOR_UNAVAILABLE' && e.reason === 'NO_RECENT_DATA');
await assert.rejects(m3.loadAdminUsage('admin', '24h'), (e) => e.code === 'RESOURCE_MONITOR_UNAVAILABLE');
assert.throws(() => m3.loadCustomerUsage('owner1', '90d'), (e) => e.code === 'RESOURCE_RANGE_INVALID');
assert.equal(resourceMonitorFailure({ code: 'RESOURCE_RANGE_INVALID' }).status, 400);
const noData = resourceMonitorFailure({ code: 'RESOURCE_MONITOR_UNAVAILABLE', reason: 'NO_RECENT_DATA' });
assert.equal(noData.status, 503); assert.equal(noData.code, 'RESOURCE_MONITOR_UNAVAILABLE'); assert.match(noData.note, /sampler/);
// Başarısızlık önbelleğe alınmaz
let attempts = 0;
const flaky = fakeDb({ customerRows: ([, h, mm]) => { attempts++; if (attempts === 1) throw Object.assign(new Error('boom'), { code: 'XX000' }); return customerRows([null, h, mm]); } });
const m4 = createSentinelMetrics({ db: flaky.db, withUserImpl: flaky.withUserImpl, now: () => now });
await assert.rejects(m4.loadCustomerUsage('owner1', '1h'), (e) => e.reason === 'DB_ERROR' && !String(e.message).includes('boom'));
assert.equal((await m4.loadCustomerUsage('owner1', '1h')).history.length, 4);

// --- Yönetici: host + tüm konteynerler; bellek GB'a çevrilir ve rapor MB'a döndürür; load/swap taşınır.
const adminRows = ([, hours]) => (hours === 6 ? [3, 2, 1, 0] : [60, 40, 20, 0]).map((m) => ({
  bucket_at: at(m), host_json: { cpu: 40, cpus: 4, mem_used_mb: 5632, mem_total_mb: 8192, swap_used_mb: m === 0 ? 1024 : null, load: m === 0 ? [5, 4, 3] : null },
  containers_json: { 'abcdef123-new': [20, 200], 'database123': [1, 60], coolify: [3, 210], broken: [null, 4] },
}));
const fa = fakeDb({ adminRows });
const admin = await createSentinelMetrics({ db: fa.db, now: () => now }).loadAdminUsage('admin', '24h');
const adminReport = buildResourceUsageReport(admin, inventory);
assert.equal(adminReport.source, 'SENTINEL'); assert.equal(adminReport.cpuCount, 4); assert.equal(adminReport.stale, false);
assert.equal(adminReport.host.memoryMb, 5632); assert.equal(adminReport.host.totalMemoryMb, 8192); assert.equal(adminReport.host.swapUsedMb, 1024); assert.deepEqual(adminReport.host.load, [5, 4, 3]);
assert.equal(adminReport.hostTimeline.length, 4); assert.equal(adminReport.unmapped[0].name, 'coolify');
assert.ok(!adminReport.unmapped.some((u) => u.name === 'broken'), 'değeri eksik konteyner atlanır');
assert.equal(adminReport.resources.find((r) => r.resource_id === 'app').current.memoryMb, 200);

// --- Eski veri: son nokta 15 dk'dan eskiyse rapor `stale` der (hata değil).
const old = fakeDb({ customerRows: () => [{ bucket_at: at(120), host_cpus: 4, container_name: 'abcdef123-x', cpu_percent: '1', memory_mb: '1' }] });
const stale = buildCustomerResourceReport(await createSentinelMetrics({ db: old.db, withUserImpl: old.withUserImpl, now: () => now }).loadCustomerUsage('owner1', '1h').catch(() => null) ?? { history: [], range: '1h' }, inventory, [], 'owner1');
assert.equal(stale.stale, true);
assert.equal(SENTINEL_STALE_MS, 15 * 60_000);

// --- Yapı konteyneri: tam ad, pencere yapıya göre daraltılır, başka konteyner verisi dönmez.
const fb = fakeDb({ containerRows: ([name]) => (name === 'build-1' ? [{ sample_time: at(2), cpu_percent: '25', memory_mb: '300', host_cpus: 4 }, { sample_time: at(1), cpu_percent: '50', memory_mb: '400', host_cpus: 4 }] : []) });
const mb = createSentinelMetrics({ db: fb.db, now: () => now });
const usage = makeBuildResourceUsage({
  getBuild: async (uid) => { if (uid !== 'owner') throw Error('denied'); return { id: 'build-1', status: 'in_progress', startedAt: at(10).toISOString() }; },
  loadUsage: (range, options) => mb.loadContainerUsage(options.containerName, options),
});
await assert.rejects(usage('other', 'dep', 'build-1')); assert.equal(fb.calls.length, 0, 'sahiplik denetimi telemetriden önce');
const buildReport = await usage('owner', 'dep', 'build-1');
assert.equal(buildReport.scope, 'BUILD_HELPER_ONLY'); assert.equal(buildReport.samples.length, 2);
assert.equal(buildReport.peakMemoryMb, 400); assert.equal(buildReport.peakCpuVcpu, 2); // 50 % x 4 çekirdek / 100
const [name, fromIso] = fb.calls[0].values; assert.equal(name, 'build-1'); assert.equal(fromIso, at(11).toISOString());
assert.equal((await mb.loadContainerUsage('bad name;drop', {})).history.length, 0); assert.equal(fb.calls.length, 1, 'geçersiz ad DB\'ye gitmez');

// --- Sentinel id'si çıplak Coolify UUID'sidir (docker adındaki zaman eki yok): eşleşme ve yapı adı geri düşüşü.
import { matchesResource } from './resource-usage.js';
assert.ok(matchesResource('abcdef123', inventory[0]) && matchesResource('candidate123', inventory[0]) && !matchesResource('abcdef1234', inventory[0]));
const fs2 = fakeDb({ containerRows: ([name]) => (name === 'fake00000000000000000005' ? [{ sample_time: at(1), cpu_percent: '5', memory_mb: '64', host_cpus: 4 }] : []) });
const m5 = createSentinelMetrics({ db: fs2.db, now: () => now });
const viaSuffixed = await m5.loadContainerUsage('fake00000000000000000005-20261201T105812', {});
assert.equal(viaSuffixed.history.length, 1); assert.equal(viaSuffixed.history[0].stats[0].n, 'fake00000000000000000005');
assert.deepEqual(fs2.calls.map((c) => c.values[0]), ['fake00000000000000000005-20261201T105812', 'fake00000000000000000005']);
assert.equal((await m5.loadContainerUsage('unknown-helper', {})).history.length, 0);

// --- SQL sözleşmesi: dar yetki, sahiplik denetimleri, REVOKE/GRANT.
const migration = fs.readFileSync(new URL('../../db/207_sentinel_metric_samples.sql', import.meta.url), 'utf8');
const code = migration.split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n');
assert.equal((code.match(/SECURITY DEFINER SET search_path = public, pg_temp/g) || []).length, 3);
assert.match(code, /app_current_user_id\(\) IS DISTINCT FROM p_user/); assert.match(code, /active administrator required/); assert.match(code, /SENTINEL_SERVER_ONLY/);
assert.match(code, /ENABLE ROW LEVEL SECURITY/); assert.match(code, /REVOKE ALL ON sentinel_metric_samples FROM PUBLIC/);
for (const fn of ['customer_resource_samples(uuid, integer, integer)', 'sentinel_admin_samples(uuid, integer, integer)', 'sentinel_container_samples(text, timestamptz, timestamptz)']) {
  assert.ok(code.includes(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC`) && code.includes(`GRANT EXECUTE ON FUNCTION ${fn} TO hosting_app`), fn);
}
assert.ok(!/GRANT\s+(SELECT|ALL)[^;]*sentinel_metric_samples/i.test(code), 'tabloya doğrudan yetki verilmez');
// --- Hata eşlemesi: ham hata metni e-postaya girmez; eski Beszel nedenleri artık tanınmaz.
const unknownFailure = resourceMonitorFailure(new Error('connection terminated: password=hunter2'));
assert.deepEqual([unknownFailure.status, unknownFailure.code], [503, 'RESOURCE_MONITOR_UNAVAILABLE']);
assert.doesNotMatch(unknownFailure.note, /hunter2|password/); assert.match(unknownFailure.note, /UNEXPECTED/);
assert.match(resourceMonitorFailure({ code: 'RESOURCE_MONITOR_UNAVAILABLE', reason: 'READ_TIMEOUT' }).note, /UNEXPECTED/);
assert.equal(resourceMonitorFailure({ reason: 'NOT_CONFIGURED' }).code, 'RESOURCE_MONITOR_UNAVAILABLE');
assert.equal(alertDedupeKey('RESOURCE_MONITOR_UNAVAILABLE', 'svc-1'), alertDedupeKey('RESOURCE_MONITOR_UNAVAILABLE', ''));

// --- db/248: müşteri fonksiyonu 207'deki sözleşmeyi korur, jsonb'u tek geçişte açar (çift başına eşleme yok).
const fast = fs.readFileSync(new URL('../../db/248_customer_resource_samples_fast.sql', import.meta.url), 'utf8');
const fastCode = fast.split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n');
assert.match(fastCode, /CREATE OR REPLACE FUNCTION customer_resource_samples\(p_user uuid, p_hours integer, p_bucket_minutes integer\)/);
assert.match(fastCode, /SECURITY DEFINER SET search_path = public, pg_temp/); assert.match(fastCode, /app_current_user_id\(\) IS DISTINCT FROM p_user/);
assert.match(fastCode, /raw AS MATERIALIZED/); assert.equal((fastCode.match(/jsonb_each\(/g) || []).length, 1);
assert.match(fastCode, /SELECT DISTINCT r\.nm FROM raw r/, 'eşleme yalnız ayrık kapsayıcı adları üzerinde');
assert.match(fastCode, /p_hours NOT BETWEEN 1 AND 720/);
assert.ok(fastCode.includes('REVOKE ALL ON FUNCTION customer_resource_samples(uuid, integer, integer) FROM PUBLIC') && fastCode.includes('TO hosting_app'));
assert.ok(!/DROP\s/i.test(fastCode));
assert.deepEqual(customerRowsToRecords([]).records, []); assert.deepEqual(adminRowsToRecords([]).records, []);
console.log('PASS: sentinel-metrics (müşteri/yönetici/yapı kaynakları, rapor sözleşmesi, hata kodları, önbellek, SQL yetki sözleşmesi)');
