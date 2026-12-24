// Kaynak kullanımı: Coolify Sentinel'in dakikalık metrikleri (eski Beszel entegrasyonunun yerini aldı; Beszel kodu kaldırıldı).
//
// Veri akışı: host'taki deployvera-server-load-sampler her çalışmada `docker exec coolify-sentinel` ile Sentinel'in
// 60 sn çözünürlüklü geçmişini okuyup `sentinel_metric_samples` tablosuna yazar (db/207, docs/ops/SENTINEL_METRICS.md).
// API Sentinel'e hiç bağlanmaz; yalnız bu tabloyu SECURITY DEFINER fonksiyonlarla okur. Böylece üçüncü bir ağ
// bağımlılığı, zaman aşımı ya da ek bir yapılandırma değişkeni yoktur.
//
// Dönüş biçimi, rapor kurucularının (resource-usage.js, build-resource-usage.js) Beszel döneminden beri aldığı biçimle
// aynıdır: {system, history:[{created, stats:[{n,c,m}]}], hostHistory, latest, latestHost, range, intervalMinutes}.
// Böylece rapor JSON'u (panelin tükettiği) değişmez. `c` = CPU %, tüm makineye göre (0-100); `m` = bellek MB.
import sql from '../config/db.js';
import { withUser } from './db-context.js';

export const resourceRanges = { '1h': { hours: 1, minutes: 1 }, '24h': { hours: 24, minutes: 20 }, '7d': { hours: 168, minutes: 120 }, '30d': { hours: 720, minutes: 480 } };

// Örnekleyici timer'ı 10 dk'da bir çalışır (deployvera-server-load-sampler.timer); her çalışma son çalışmadan beri
// olan dakikalık noktaları getirir. Bu yüzden "bayat" eşiği eski Beszel'inkinden (3 dk) büyüktür.
export const SENTINEL_STALE_MS = 15 * 60_000;
// Bu süreden uzun süredir hiç örnek yazılmadıysa rapor yerine RESOURCE_MONITOR_UNAVAILABLE döner.
export const SENTINEL_MAX_AGE_HOURS = 6;
const CACHE_MS = 30_000;

/** `reason` sabit bir kümeden gelir; yönetici e-postasına ve günlüğe güvenle yazılabilir (bkz. resource-monitor-error.js). */
const monitorError = (reason, message) => Object.assign(new Error(message), { code: 'RESOURCE_MONITOR_UNAVAILABLE', reason });
const num = (value) => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));
const iso = (value) => { const at = value instanceof Date ? value.getTime() : Date.parse(String(value)); return Number.isFinite(at) ? new Date(at).toISOString() : null; };

function checkRange(range) {
  if (!Object.hasOwn(resourceRanges, range)) throw Object.assign(new Error('Invalid monitoring range'), { code: 'RESOURCE_RANGE_INVALID' });
  return resourceRanges[range];
}

/** Müşteri fonksiyonu satırları (kova başına >=1 satır) -> [{created, stats:[{n,c,m}]}] ve CPU sayısı. */
export function customerRowsToRecords(rows) {
  const byBucket = new Map();
  let cpus = null;
  for (const row of rows) {
    const created = iso(row.bucket_at);
    if (!created) continue;
    if (!byBucket.has(created)) byBucket.set(created, { created, stats: [] });
    cpus = num(row.host_cpus) ?? cpus;
    const c = num(row.cpu_percent), m = num(row.memory_mb);
    if (row.container_name && c !== null && m !== null) byBucket.get(created).stats.push({ n: String(row.container_name), c, m });
  }
  return { records: [...byBucket.values()].sort((a, b) => a.created.localeCompare(b.created)), cpus };
}

/** Yönetici fonksiyonu satırları -> konteyner kayıtları + host kayıtları. Host bellek/swap GB'a çevrilir (rapor *1024 yapar). */
export function adminRowsToRecords(rows) {
  const records = [], hostRecords = [];
  let cpus = null;
  for (const row of rows) {
    const created = iso(row.bucket_at);
    if (!created) continue;
    const host = row.host_json || {}, containers = row.containers_json || {};
    cpus = num(host.cpus) ?? cpus;
    const gb = (mb) => (num(mb) === null ? null : num(mb) / 1024);
    hostRecords.push({ created, stats: { cpu: num(host.cpu), mu: gb(host.mem_used_mb), m: gb(host.mem_total_mb), su: gb(host.swap_used_mb), la: Array.isArray(host.load) ? host.load : [] } });
    records.push({ created, stats: Object.entries(containers).flatMap(([n, v]) => (Array.isArray(v) && num(v[0]) !== null && num(v[1]) !== null ? [{ n, c: num(v[0]), m: num(v[1]) }] : [])) });
  }
  return { records, hostRecords, cpus };
}

const dbFailure = (error) => {
  if (error?.code === 'RESOURCE_MONITOR_UNAVAILABLE' || error?.code === 'RESOURCE_RANGE_INVALID') return error;
  // Yetki hataları (42501) kodumuzdan gelir; ham metin yalnız günlüğe gider.
  console.error(`[sentinel-metrics] okuma başarısız: ${error?.code || error?.name}: ${error?.message}`);
  return monitorError('DB_ERROR', 'Monitoring read failed');
};

/** Aynı anahtar için 30 sn önbellek + tek uçuş; arıza önbelleğe alınmaz. */
function memo(cache, key, load, now) {
  const hit = cache.get(key);
  if (hit && now() - hit.at < CACHE_MS) return hit.promise;
  const promise = load();
  cache.set(key, { at: now(), promise });
  promise.catch(() => { if (cache.get(key)?.promise === promise) cache.delete(key); });
  if (cache.size > 500) for (const [k, v] of cache) if (now() - v.at >= CACHE_MS) cache.delete(k);
  return promise;
}

/**
 * `fetchRows(hours, bucketMinutes)` kaynağı soyutlar (test için sahte DB). Son 6 saat 1 dk çözünürlükte okunur:
 * son kova "şimdiki" değerdir ve veri yokluğu burada anlaşılır; 1h aralığı bu okumadan türetilir.
 */
async function load({ range, fetchRows, convert, now }) {
  const period = checkRange(range);
  const recent = convert(await fetchRows(SENTINEL_MAX_AGE_HOURS, 1));
  if (!recent.records.length) throw monitorError('NO_RECENT_DATA', 'No monitoring samples in the recent window');
  const since = (hours) => now() - hours * 3600_000;
  let history = recent.records.filter((r) => Date.parse(r.created) >= since(1));
  let hostHistory = (recent.hostRecords || []).filter((r) => Date.parse(r.created) >= since(1));
  let cpus = recent.cpus;
  if (range !== '1h') {
    const full = convert(await fetchRows(period.hours, period.minutes));
    history = full.records; hostHistory = full.hostRecords || []; cpus = full.cpus ?? cpus;
  }
  return {
    system: { name: 'DeployVera', info: { t: cpus } },
    history, hostHistory,
    latest: recent.records.at(-1), latestHost: recent.hostRecords?.at(-1) ?? null,
    range, intervalMinutes: period.minutes,
  };
}

export function createSentinelMetrics({ db = sql, withUserImpl = withUser, now = Date.now } = {}) {
  const cache = new Map();

  /** Yönetici: tüm konteynerler + host. */
  function loadAdminUsage(adminId, range = '24h') {
    checkRange(range);
    return memo(cache, `admin:${adminId}:${range}`, () => load({
      range, now, convert: adminRowsToRecords,
      fetchRows: (hours, minutes) => db`SELECT * FROM sentinel_admin_samples(${adminId}::uuid, ${hours}, ${minutes})`,
    }).catch((error) => { throw dbFailure(error); }), now);
  }

  /** Müşteri: yalnız kendi (ve paylaşılan hizmetlerinin) konteynerleri; host verisi hiç dönmez. */
  function loadCustomerUsage(userId, range = '24h') {
    checkRange(range);
    return memo(cache, `user:${userId}:${range}`, () => load({
      range, now,
      convert: (rows) => ({ ...customerRowsToRecords(rows), hostRecords: [] }),
      fetchRows: (hours, minutes) => withUserImpl(userId, (tx) => tx`SELECT * FROM customer_resource_samples(${userId}::uuid, ${hours}, ${minutes})`),
    }).catch((error) => { throw dbFailure(error); }), now);
  }

  /** Yapı yardımcı konteyneri (tam ad): ham dakikalık noktalar. Sahiplik denetimi çağıranda yapılır. */
  async function loadContainerUsage(requested, { from, to } = {}) {
    let name = requested;
    const empty = { system: { name: 'DeployVera', info: { t: null } }, history: [], latest: null, range: 'custom', intervalMinutes: 1 };
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/.test(String(name))) return empty;
    const end = Number.isFinite(Date.parse(to)) ? Date.parse(to) : now();
    const start = Number.isFinite(Date.parse(from)) ? Date.parse(from) : end - 3600_000;
    // Fonksiyon 48 saatten uzun pencere kabul etmez; uzun yapılar için en yeni 48 saat okunur.
    const lower = Math.max(start, end - 47 * 3600_000);
    try {
      // Sentinel kayıtları kendi id'siyle tutar (Coolify kaynak UUID'si); docker adındaki `-YYYYMMDDTHHMMSS` eki atılarak da denenir.
      const candidates = [...new Set([String(name), String(name).replace(/-\d{8}T\d{6}$/, '')])];
      let rows = [];
      for (const candidate of candidates) {
        rows = await db`SELECT * FROM sentinel_container_samples(${candidate}, ${new Date(lower).toISOString()}::timestamptz, ${new Date(end).toISOString()}::timestamptz)`;
        if (rows.length) { name = candidate; break; }
      }
      const cpus = rows.map((r) => num(r.host_cpus)).findLast((v) => v !== null) ?? null;
      const records = rows.flatMap((r) => (num(r.cpu_percent) !== null && num(r.memory_mb) !== null && iso(r.sample_time)
        ? [{ created: iso(r.sample_time), stats: [{ n: String(name), c: num(r.cpu_percent), m: num(r.memory_mb) }] }] : []));
      return { system: { name: 'DeployVera', info: { t: cpus } }, history: records, latest: null, range: 'custom', intervalMinutes: 1 };
    } catch (error) { throw dbFailure(error); }
  }

  return { loadAdminUsage, loadCustomerUsage, loadContainerUsage };
}

const defaultMetrics = createSentinelMetrics();
export const loadAdminUsage = defaultMetrics.loadAdminUsage;
export const loadCustomerUsage = defaultMetrics.loadCustomerUsage;
export const loadContainerUsage = defaultMetrics.loadContainerUsage;
