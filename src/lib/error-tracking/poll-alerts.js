import { mapLimited } from "./usage.js";

/**
 * Yeni hata uyarıları — API tarafı yoklama (GlitchTip webhook'u üretimde API'ye ulaşamadığı için).
 * Her etkin satır için çözülmemiş sorunlar listelenir; ilk görülme zamanı (firstSeen) satırın imlecinden (last_alert_at; boşsa created_at)
 * SONRA olan sorunlar "yeni" sayılır ve (hizmet, başlık) saatlik + hizmet günlük sınırı altında sahibe tek e-posta gider.
 * İmleç yalnız satır başarıyla okunduktan sonra ilerler; GlitchTip hatasında ilerlemez (sonraki tur yeniden dener).
 * E-posta gönderme hatası sorunu "işlenmiş" sayar (webhook işleyicisiyle aynı: tekrar denenmez, sel yaratmaz).
 * Loglanan tek şey sayaçlardır: başlık, e-posta adresi, olay içeriği ve slug LOGLANMAZ.
 */
export const ALERT_POLL_INTERVAL_MS = 2 * 60_000;
export const ALERT_POLL_ROW_LIMIT = 200;
export const ALERT_POLL_CONCURRENCY = 4;
export const ALERT_POLL_TIMEOUT_MS = 5000;
export const ALERT_POLL_PAGE_LIMIT = 100;
export const ALERT_POLL_MAX_MAILS_PER_ROW = 5; // tur başına satır başına (sel koruması; kalanlar limiter'a takılırdı)
export const ALERT_CURSOR_MARGIN_MS = 60_000;

const withTimeout = (promise, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("timeout")), ms);
  promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
});

const ms = (v) => {
  if (v instanceof Date) return v.getTime();
  const t = Date.parse(String(v ?? ""));
  return Number.isFinite(t) ? t : NaN;
};

export async function notifyNewIssues({
  client, store, limiter, send, now = () => Date.now(), logger = console,
  limit = ALERT_POLL_ROW_LIMIT, concurrency = ALERT_POLL_CONCURRENCY, timeoutMs = ALERT_POLL_TIMEOUT_MS,
}) {
  const stats = { checked: 0, mailed: 0, failed: 0 };
  const rows = await store.alertCandidates(limit);

  await mapLimited(rows, concurrency, async (row) => {
    try {
      if (!row.email) return;
      const t = now();
      const created = ms(row.created_at);
      const cursor = Math.max(ms(row.last_alert_at) || 0, Number.isFinite(created) ? created : 0);
      stats.checked += 1;

      const { issues } = await withTimeout(
        client.listIssues(row.org_slug, row.project_slug, { status: "unresolved", limit: ALERT_POLL_PAGE_LIMIT }), timeoutMs);

      let maxSeen = 0;
      const fresh = [];
      for (const issue of issues) {
        const first = ms(issue.firstSeen);
        if (!Number.isFinite(first) || first <= cursor) continue;
        if (first > maxSeen) maxSeen = first;
        fresh.push({ first, title: issue.title });
      }
      fresh.sort((a, b) => a.first - b.first);

      let handled = 0;
      for (const item of fresh) {
        if (!item.title) continue;
        if (handled >= ALERT_POLL_MAX_MAILS_PER_ROW) break;
        handled += 1;
        try {
          if (!(await limiter.allow(row.service_id, item.title))) continue;
          await send({
            userId: row.user_id, to: row.email, lang: row.language, title: item.title,
            projectName: row.service_label, serviceId: row.service_id,
          });
          stats.mailed += 1;
        } catch {
          stats.failed += 1; // adres/içerik loglanmaz
        }
      }
      // Tavan aşılırsa (kalan sorunlar atlanır) imleç yine ilerler: kalanlar zaten saatlik/günlük sınırda e-posta üretmezdi.
      const next = Math.max(cursor, maxSeen, t - ALERT_CURSOR_MARGIN_MS);
      if (next > cursor) await store.setAlertCursor(row.service_id, new Date(next).toISOString());
    } catch {
      stats.failed += 1; // GlitchTip/DB hatası: imleç ilerlemez, sessizce atlanır
    }
  });
  if (stats.failed) logger.warn?.(`[error-tracking] uyarı yoklaması: ${stats.failed} hata`);
  return stats;
}
