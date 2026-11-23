import sql from "../config/db.js";
import { sendNewsletterMail, isConfigured } from "./mailer.js";
import { acquireLock } from "./redis-lock.js";
import { copyFor, normalizeEmail, unsubscribeToken, unsubscribeUrl } from "./newsletter-content.js";

const running = new Set();
// Çok replikada aynı kampanyanın iki yerde gönderilmemesi için Redis kilidi;
// istemci index.js'ten verilir (yoksa yalnız süreç içi `running` korur).
let lockClient = null;
export const setCampaignLockClient = (client) => { lockClient = client; };

async function lockCampaign(id) {
  if (!lockClient) return null;
  let lock;
  try {
    lock = await acquireLock(lockClient, `newsletter:send:${id}`);
  } catch (error) {
    console.error(`[newsletter] ${id} kilidi alınamadı: ${error.message}`);
    throw new NewsletterError("LOCK_UNAVAILABLE", 503);
  }
  if (!lock) throw new NewsletterError("ALREADY_SENDING", 409);
  return lock;
}
const THROTTLE_MS = Number(process.env.NEWSLETTER_THROTTLE_MS ?? 250);

const secret = () => process.env.SESSION_SECRET;
const panelBase = () => (process.env.PANEL_URL || (process.env.CORS_ORIGIN || "").split(",")[0].trim() || "http://localhost:5173").replace(/\/+$/, "");

export class NewsletterError extends Error {
  constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}

function links(email) {
  const key = secret();
  if (!key) throw new NewsletterError("NEWSLETTER_NOT_CONFIGURED", 503);
  const oneClickBase = (process.env.NEWSLETTER_API_URL || "").replace(/\/+$/, "");
  const query = new URLSearchParams({ e: normalizeEmail(email), t: unsubscribeToken(email, key) });
  return { unsubscribeUrl: unsubscribeUrl(panelBase(), email, key), oneClickUrl: oneClickBase ? `${oneClickBase}/newsletter/unsubscribe?${query}` : undefined };
}

export async function audienceSummary(kind) {
  const rows = await sql`
    SELECT language, source, count(*)::int AS count
    FROM admin_newsletter_audience(${kind})
    GROUP BY language, source ORDER BY language, source`;
  return { total: rows.reduce((sum, row) => sum + row.count, 0), rows };
}

export const createCampaign = async ({ kind, subjects, bodies, adminId }) => {
  const [row] = await sql`
    INSERT INTO newsletter_campaigns (kind, subjects, bodies, created_by)
    VALUES (${kind}, ${sql.json(subjects)}, ${sql.json(bodies)}, ${adminId}) RETURNING *`;
  return row;
};

export const listCampaigns = () => sql`
  SELECT c.id, c.kind, c.status, c.subjects, c.created_at, c.started_at, c.finished_at,
         count(d.*) FILTER (WHERE d.status = 'SENT')::int AS sent,
         count(d.*) FILTER (WHERE d.status = 'FAILED')::int AS failed
  FROM newsletter_campaigns c
  LEFT JOIN newsletter_deliveries d ON d.campaign_id = c.id
  GROUP BY c.id ORDER BY c.created_at DESC LIMIT 50`;

export const getCampaign = async (id) => (await sql`SELECT * FROM newsletter_campaigns WHERE id = ${id}`)[0] ?? null;

export async function sendTest(campaign, { to, language }) {
  if (!isConfigured()) throw new NewsletterError("MAIL_NOT_CONFIGURED", 503);
  const copy = copyFor(language, campaign.subjects, campaign.bodies);
  await sendNewsletterMail({ to, lang: copy.lang, subject: `[TEST] ${copy.subject}`, body: copy.body, ...links(to) });
  return { language: copy.lang };
}

async function run(id) {
  const campaign = await getCampaign(id);
  const audience = await sql`SELECT email, language, source FROM admin_newsletter_audience(${campaign.kind})`;
  for (const person of audience) {
    // Re-read the state before every mail: a cancel stops the loop at once and
    // an address that any identical campaign already reached is never mailed again.
    const [state] = await sql`
      SELECT c0.status,
        EXISTS (
          SELECT 1 FROM newsletter_deliveries d
          JOIN newsletter_campaigns c ON c.id = d.campaign_id
          WHERE d.email = ${person.email} AND d.status = 'SENT'
            AND c.kind = c0.kind AND c.subjects = c0.subjects AND c.bodies = c0.bodies
        ) AS duplicate
      FROM newsletter_campaigns c0 WHERE c0.id = ${id}`;
    if (!state || state.status !== "SENDING") return;
    if (state.duplicate) continue;
    const copy = copyFor(person.language, campaign.subjects, campaign.bodies);
    try {
      const result = await sendNewsletterMail({ to: person.email, lang: copy.lang, subject: copy.subject, body: copy.body, ...links(person.email) });
      // Geçici/işaretli alıcıya posta gitmedi (mailer kapısı): "SENT" yazılmaz.
      if (result?.suppressed) continue;
      await sql`
        INSERT INTO newsletter_deliveries (campaign_id, email, language, source, status)
        VALUES (${id}, ${person.email}, ${copy.lang}, ${person.source}, 'SENT')
        ON CONFLICT (campaign_id, email) DO UPDATE SET status = 'SENT', error = NULL, sent_at = now()`;
    } catch (error) {
      await sql`
        INSERT INTO newsletter_deliveries (campaign_id, email, language, source, status, error)
        VALUES (${id}, ${person.email}, ${copy.lang}, ${person.source}, 'FAILED', ${String(error.message).slice(0, 300)})
        ON CONFLICT (campaign_id, email) DO UPDATE SET status = 'FAILED', error = EXCLUDED.error, sent_at = now()`;
    }
    await new Promise((resolve) => setTimeout(resolve, THROTTLE_MS));
  }
  await sql`UPDATE newsletter_campaigns SET status = 'SENT', finished_at = now() WHERE id = ${id} AND status = 'SENDING'`;
}

export const isRunning = (id) => running.has(id);

/**
 * Claims a DRAFT, an interrupted SENDING or a CANCELLED campaign and sends in
 * the background. Never starts while another campaign with identical content
 * is sending, and each address receives identical content at most once.
 */
export async function startCampaign(id) {
  if (!isConfigured()) throw new NewsletterError("MAIL_NOT_CONFIGURED", 503);
  links("check@example.com"); // fails early when the signing secret is missing
  if (running.has(id)) throw new NewsletterError("ALREADY_SENDING", 409);
  const lock = await lockCampaign(id);
  try {
    await claimAndStart(id, lock);
  } catch (error) {
    await lock?.release();
    throw error;
  }
}

async function claimAndStart(id, lock) {
  const [twin] = await sql`
    SELECT o.id FROM newsletter_campaigns c
    JOIN newsletter_campaigns o ON o.id <> c.id AND o.kind = c.kind AND o.subjects = c.subjects AND o.bodies = c.bodies AND o.status = 'SENDING'
    WHERE c.id = ${id} LIMIT 1`;
  if (twin) throw new NewsletterError("DUPLICATE_CAMPAIGN_SENDING", 409);
  const [claimed] = await sql`
    UPDATE newsletter_campaigns SET status = 'SENDING', started_at = COALESCE(started_at, now()), finished_at = NULL
    WHERE id = ${id} AND status IN ('DRAFT', 'SENDING', 'CANCELLED') RETURNING id`;
  if (!claimed) throw new NewsletterError("CAMPAIGN_NOT_SENDABLE", 409);
  running.add(id);
  run(id)
    .catch((error) => console.error(`[newsletter] ${id} gönderimi kesildi: ${error.message}`))
    .finally(() => {
      running.delete(id);
      void lock?.release();
    });
}

export async function cancelCampaign(id) {
  const [row] = await sql`
    UPDATE newsletter_campaigns SET status = 'CANCELLED', finished_at = now()
    WHERE id = ${id} AND status IN ('DRAFT', 'SENDING') RETURNING id`;
  if (!row) throw new NewsletterError("CAMPAIGN_NOT_CANCELLABLE", 409);
}

export async function deleteCampaign(id) {
  if (running.has(id)) throw new NewsletterError("CAMPAIGN_RUNNING", 409);
  await sql`DELETE FROM newsletter_deliveries WHERE campaign_id = ${id}`;
  const [row] = await sql`DELETE FROM newsletter_campaigns WHERE id = ${id} RETURNING id`;
  if (!row) throw new NewsletterError("CAMPAIGN_NOT_FOUND", 404);
}

export async function unsubscribe(email) {
  await sql`SELECT newsletter_unsubscribe(${normalizeEmail(email)})`;
}
