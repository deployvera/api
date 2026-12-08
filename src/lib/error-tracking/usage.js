/**
 * Hata takibi kullanım görünümü (yalnız operatör): kim, hangi hizmette, ne kadar. Salt okunur.
 * DB: db/230 fonksiyonları (sunucu oturumu). GlitchTip: mevcut istemcinin listIssues çağrısı (ucuz kısmi sayım).
 *
 * Sayılar YAKLAŞIKTIR: GlitchTip proje başına ucuz bir istatistik ucu sunmadığı varsayılarak, projenin ilk sayfasındaki
 * (en çok 100) çözülmemiş sorunlar sayılır; olay sayısı bu sorunların `count` alanlarının toplamıdır (saklama 30 gün).
 * 24 saat: son 24 saatte görülen sorun sayısı (lastSeen). Sayfa doluysa truncated=true (gerçek değer daha büyük olabilir).
 * DSN anahtarı, bot jetonu, olay içeriği ve başlıklar HİÇBİR ZAMAN döndürülmez.
 */
export const USAGE_PAGE_LIMIT = 100;
export const USAGE_CONCURRENCY = 4;
export const USAGE_TIMEOUT_MS = 5000;
export const LIST_MAX = 100;

const clamp = (value, min, max, fallback) => {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
export const parseUsageQuery = (query = {}) => ({
  limit: clamp(query.limit, 1, LIST_MAX, 50),
  offset: clamp(query.offset, 0, 100000, 0),
  usage: !(query.usage === "0" || query.usage === "false" || query.usage === false || query.usage === 0),
});

/** Veritabanı: toplamlar + tek sayfa satır. `sql` etiketli şablon (sunucu oturumu). */
export async function readUsageRows(sql, { limit, offset }) {
  const [totals] = await sql`SELECT * FROM error_tracking_admin_totals()`;
  const rows = await sql`SELECT * FROM error_tracking_admin_list(${limit}, ${offset})`;
  return {
    totals: {
      enabled: Number(totals?.enabled_count ?? 0),
      active: Number(totals?.active_count ?? 0),
      suspended: Number(totals?.suspended_count ?? 0),
      enabled_last_7d: Number(totals?.enabled_last_7d ?? 0),
      by_plan: totals?.by_plan && typeof totals.by_plan === "object" ? totals.by_plan : {},
    },
    rows,
  };
}

const withTimeout = (promise, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("timeout")), ms);
  promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
});

/** Tek proje için yaklaşık kullanım; hata/zaman aşımında null (ayrıntı sızdırılmaz). */
export async function fetchProjectUsage(client, row, { timeoutMs = USAGE_TIMEOUT_MS, now = Date.now() } = {}) {
  try {
    const { issues, nextCursor } = await withTimeout(
      client.listIssues(row.org_slug, row.project_slug, { status: "unresolved", limit: USAGE_PAGE_LIMIT }), timeoutMs);
    const dayAgo = now - 24 * 3600 * 1000;
    let events = 0;
    let active24h = 0;
    for (const issue of issues) {
      events += issue.count;
      const seen = Date.parse(issue.lastSeen ?? "");
      if (Number.isFinite(seen) && seen >= dayAgo) active24h += 1;
    }
    return { issues: issues.length, issues_active_24h: active24h, events_30d: events, approximate: true, truncated: Boolean(nextCursor) };
  } catch {
    return null;
  }
}

/** En çok `concurrency` eşzamanlı çağrı ile sırayla. */
export async function mapLimited(items, concurrency, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}

/**
 * Yanıtı oluşturur. `contact(email)` -> yanıta eklenecek alanlar ({email} ya da {contact_masked}).
 * `client` yoksa (özellik kapalı) ya da `withUsage` false ise usage null döner.
 */
export async function buildUsageReport({ totals, rows }, { client, withUsage = true, contact, concurrency = USAGE_CONCURRENCY, timeoutMs, now }, paging) {
  const usable = Boolean(client) && withUsage;
  const usages = usable ? await mapLimited(rows, concurrency, (row) => fetchProjectUsage(client, row, { timeoutMs, now })) : rows.map(() => null);
  const services = rows.map((row, i) => ({
    service_id: row.service_id,
    service_label: row.service_label,
    ...contact(row.email),
    plan_id: row.plan_id,
    is_trial: Boolean(row.is_trial),
    service_status: row.service_status,
    tracking_status: row.tracking_status,
    enabled_at: row.enabled_at instanceof Date ? row.enabled_at.toISOString() : row.enabled_at ?? null,
    usage: usages[i],
  }));
  return {
    totals,
    paging: { limit: paging.limit, offset: paging.offset, returned: services.length, has_more: paging.offset + services.length < totals.enabled },
    usage_source: !client ? "not_configured" : !withUsage ? "skipped" : usages.some((u) => u === null) && services.length ? "partial_or_unreachable" : "glitchtip_issues_first_page",
    usage_note: "Approximate: unresolved issues on the first page (max 100) per project; events_30d sums issue counts; truncated=true means more exist.",
    services,
  };
}
