import sql from "../config/db.js";
import { sendNewsletterMail, isConfigured } from "./mailer.js";
import { copyFor, normalizeEmail, unsubscribeToken, unsubscribeUrl } from "./newsletter-content.js";

const running = new Set();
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
    const copy = copyFor(person.language, campaign.subjects, campaign.bodies);
    try {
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
}

/**
 */
export async function startCampaign(id) {
  if (!isConfigured()) throw new NewsletterError("MAIL_NOT_CONFIGURED", 503);
  links("check@example.com"); // fails early when the signing secret is missing
  if (running.has(id)) throw new NewsletterError("ALREADY_SENDING", 409);
  const [claimed] = await sql`
  if (!claimed) throw new NewsletterError("CAMPAIGN_NOT_SENDABLE", 409);
  running.add(id);
  run(id)
    .catch((error) => console.error(`[newsletter] ${id} gönderimi kesildi: ${error.message}`))
}

export async function unsubscribe(email) {
  await sql`SELECT newsletter_unsubscribe(${normalizeEmail(email)})`;
}
