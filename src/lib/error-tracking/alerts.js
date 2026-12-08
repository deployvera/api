import crypto from "node:crypto";

/**
 * GlitchTip uyarı webhook'u → hizmet sahibine kısa e-posta.
 * Yol: POST /internal/glitchtip-alerts/:token (token = GLITCHTIP_ALERT_WEBHOOK_TOKEN, sabit süreli karşılaştırma; yanlışsa 404).
 * Yanıt, içeride ne olursa olsun 200'dür; gövde, başlık ve e-posta adresi LOGLANMAZ.
 */

export const ALERT_PER_TITLE_SECONDS = 3600; // aynı (hizmet, hata başlığı) için saatte en çok 1 e-posta
export const ALERT_PER_SERVICE_PER_DAY = 20;

/** express.json seçenekleri ve ayrıştırma hatası işleyicisi: bozuk gövde de 200 döner (webhook yanıtı her zaman 200; yanlış token hariç 404). */
export const ALERT_JSON_OPTIONS = Object.freeze({ limit: "64kb", type: () => true, strict: false });
export const alertParseErrorHandler = (error, _req, res, next) => (error ? res.status(200).json({ status: "ok" }) : next());

export function tokenMatches(given, expected) {
  const a = crypto.createHash("sha256").update(String(given ?? "")).digest();
  const b = crypto.createHash("sha256").update(String(expected ?? "")).digest();
  return crypto.timingSafeEqual(a, b);
}

const clip = (v, n) => String(v ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const slugOk = (v) => (/^[a-z0-9][a-z0-9_-]{0,99}$/.test(v) ? v : null);

/**
 * Slack/Discord/Teams benzeri GlitchTip webhook gövdesi (toleranslı): başlık, proje, bağlantı.
 * Başlık: attachments[0].title | sections[0].activityTitle | text. Bağlantı: attachments[0].title_link | sections[].activitySubtitle içindeki ilk URL.
 * Organizasyon: bağlantı yolunun ilk bölümü (…/<org>/issues/<id>). Proje: "Project" alanı / activitySubtitle metni.
 */
export function parseAlertPayload(body) {
  const b = body && typeof body === "object" ? body : {};
  const att = Array.isArray(b.attachments) && b.attachments[0] && typeof b.attachments[0] === "object" ? b.attachments[0] : {};
  const sec = Array.isArray(b.sections) && b.sections[0] && typeof b.sections[0] === "object" ? b.sections[0] : {};
  const embed = Array.isArray(b.embeds) && b.embeds[0] && typeof b.embeds[0] === "object" ? b.embeds[0] : {};
  const title = clip(att.title ?? embed.title ?? sec.activityTitle ?? b.title ?? b.text, 300);

  const urlIn = (s) => String(s ?? "").match(/https?:\/\/[^\s)>\]"']+/)?.[0] ?? "";
  const link = urlIn(att.title_link ?? att.titleLink ?? embed.url ?? b.url ?? b.link) || urlIn(sec.activitySubtitle) || urlIn(JSON.stringify(b.sections ?? ""));

  let orgSlug = null;
  try {
    const first = new URL(link).pathname.split("/").filter(Boolean)[0];
    orgSlug = slugOk(String(first ?? "").toLowerCase());
  } catch { /* bağlantı yok */ }

  const fields = [...(Array.isArray(att.fields) ? att.fields : []), ...(Array.isArray(embed.fields) ? embed.fields : [])];
  const projectField = fields.find((f) => f && /project/i.test(String(f.title ?? f.name ?? "")));
  let projectName = clip(projectField?.value, 120);
  if (!projectName && sec.activitySubtitle) projectName = clip(String(sec.activitySubtitle).replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"), 120);
  const projectSlug = slugOk(projectName.toLowerCase());
  return { title, link, orgSlug, projectName, projectSlug };
}

/** Sel koruması: Redis (SET NX / INCR), Redis yoksa süreç içi yedek. Hata durumunda e-posta VERMEMEK yerine yedeğe düşer. */
export function createAlertLimiter({ redis, now = () => Date.now() } = {}) {
  const mem = new Map();
  const memHit = (key, ttlMs, max) => {
    const t = now();
    const cur = mem.get(key);
    if (!cur || cur.exp <= t) {
      if (mem.size > 5000) for (const [k, v] of mem) if (v.exp <= t) mem.delete(k);
      mem.set(key, { n: 1, exp: t + ttlMs });
      return true;
    }
    cur.n += 1;
    return cur.n <= max;
  };
  return {
    /** true: e-posta gönderilebilir. */
    async allow(serviceId, title) {
      const digest = crypto.createHash("sha256").update(clip(title, 300).toLowerCase()).digest("hex").slice(0, 32);
      const day = new Date(now()).toISOString().slice(0, 10);
      const hourKey = `et-alert:h:${serviceId}:${digest}`;
      const dayKey = `et-alert:d:${serviceId}:${day}`;
      try {
        if (!redis) throw new Error("no redis");
        const set = await redis.set(hourKey, "1", { NX: true, EX: ALERT_PER_TITLE_SECONDS });
        if (set !== "OK") return false;
        const n = await redis.incr(dayKey);
        if (n === 1) await redis.expire(dayKey, 86400 + 3600);
        return n <= ALERT_PER_SERVICE_PER_DAY;
      } catch {
        return memHit(hourKey, ALERT_PER_TITLE_SECONDS * 1000, 1) && memHit(dayKey, 86_400_000, ALERT_PER_SERVICE_PER_DAY);
      }
    },
  };
}

/** Express işleyicisi. send({userId,to,lang,title,projectName,serviceId}) → mevcut mailer. */
export function createAlertHandler({ config, store, limiter, send, logger = console }) {
  return async (req, res) => {
    if (!config?.enabled || !tokenMatches(req.params?.token, config.webhookToken)) {
      return res.status(404).json({ status: "Not found" });
    }
    try {
      const parsed = parseAlertPayload(req.body);
      if (parsed.title && (parsed.orgSlug || parsed.projectSlug)) {
        const matches = await store.lookupProject(parsed.orgSlug, parsed.projectSlug);
        // Tek, kesin eşleşme gerekir (yalnız proje adıyla gelen belirsiz eşleşme sahibe yanlış e-posta gönderebilir).
        if (matches.length === 1 && matches[0].status === "active") {
          const m = matches[0];
          if (await limiter.allow(m.service_id, parsed.title)) {
            await send({
              userId: m.user_id, to: m.email, lang: m.language, title: parsed.title,
              projectName: m.service_label || parsed.projectName, serviceId: m.service_id,
            });
          }
        }
      }
    } catch (error) {
      logger.warn?.(`[error-tracking] uyarı işlenemedi (${error?.name ?? "Error"})`); // içerik/adres loglanmaz
    }
    return res.status(200).json({ status: "ok" });
  };
}
