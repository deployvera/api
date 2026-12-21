import sql from "../config/db.js";
import { withUser } from "./db-context.js";
import {
  TICKET_ATTACHMENT_MAX_PER_MESSAGE,
  TICKET_ATTACHMENT_MAX_TICKET_BYTES,
  TicketAttachmentError,
} from "./ticket-attachments.js";
import { sendAdminTicketActivityMail, sendTicketReplyMail } from "./mailer.js";

const DEPARTMENTS = new Set(["TECHNICAL", "SALES", "BILLING"]);
const PRIORITIES = new Set(["LOW", "NORMAL", "HIGH"]);
const STATUSES = new Set(["WAITING_SUPPORT", "WAITING_CUSTOMER", "CLOSED"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class TicketError extends Error {
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}

const clean = (value) => String(value ?? "").trim();

// Older clients could submit their translation keys while the feedback dialog
// was loading. Keep those keys out of customer-facing ticket subjects.
const LEGACY_FEEDBACK_KINDS = {
  "fb.kindIdea": "Öneri",
  "fb.kindIssue": "Sorun bildirimi",
  "fb.kindPraise": "Geri bildirim",
};

function normalizeLegacyFeedback(input) {
  const subject = clean(input.subject);
  const match = subject.match(/^\[fb\.subjectPrefix\]\s+(fb\.kind(?:Idea|Issue|Praise))$/);
  if (!match || !LEGACY_FEEDBACK_KINDS[match[1]]) return input;

  const kind = LEGACY_FEEDBACK_KINDS[match[1]];
  const message = clean(input.message).replace(
    new RegExp(`^fb\\.kind\\s+${match[1].replace('.', '\\.')}(?:\\n\\n)?`),
    `Tür: ${kind}\n\n`,
  );
  return { ...input, subject: `[Geri bildirim] ${kind}`, message };
}

function validateBody(value) {
  const body = clean(value);
  if (!body || body.length > 10000) throw new TicketError("TICKET_MESSAGE_INVALID");
  return body;
}

// Tek yönlü okundu bilgisi: müşteri yanıtlarına sütun asla girmez (bkz. db/258).
export const customerView = ({ customer_last_seen_at, ...ticket }) => ticket;

export async function listTickets(userId) {
  const rows = await withUser(userId, (tx) => tx`
    SELECT t.*, s.label AS service_label, d.name AS deployment_name,
      (SELECT count(*) FROM ticket_messages tm WHERE tm.ticket_id = t.id) AS message_count
    FROM tickets t
    LEFT JOIN services s ON s.id = t.service_id
    LEFT JOIN deployments d ON d.id = t.deployment_id
    ORDER BY t.updated_at DESC
  `);
  return rows.map(customerView);
}

// Yalnız talebin sahibi görüntülediğinde çağrılır; hata sayfayı bozmaz.
export function markTicketSeen(userId, ticketId) {
  if (!UUID.test(String(ticketId))) return Promise.resolve();
  return withUser(userId, (tx) => tx`SELECT ticket_mark_customer_seen(${ticketId})`)
    .catch((error) => console.error(`[tickets] görüldü kaydı yazılamadı: ${error.message}`));
}

export async function findTicket(userId, ticketId) {
  if (!UUID.test(String(ticketId))) return null;
  return withUser(userId, async (tx) => {
    const [ticket] = await tx`
      SELECT t.*, s.label AS service_label, d.name AS deployment_name
      FROM tickets t
      LEFT JOIN services s ON s.id = t.service_id
      LEFT JOIN deployments d ON d.id = t.deployment_id
      WHERE t.id = ${ticketId}
    `;
    if (!ticket) return null;
    // Aynı işlem bağlantısında iki sorgu birlikte gönderilir (postgres.js boru hattı): ardışık
    // beklemek her biri için ayrı bir ağ gidiş-dönüşü demekti.
    const [messages, attachments] = await Promise.all([
      tx`SELECT * FROM ticket_messages WHERE ticket_id = ${ticketId} ORDER BY created_at`,
      tx`
        SELECT id, ticket_id, message_id, filename, mime_type, size_bytes, sha256, created_at
        FROM ticket_attachments WHERE ticket_id = ${ticketId} ORDER BY created_at
      `,
    ]);
    const byMessage = new Map();
    for (const attachment of attachments) {
      const list = byMessage.get(attachment.message_id) || [];
      list.push(attachment);
      byMessage.set(attachment.message_id, list);
    }
    return { ...customerView(ticket), messages: messages.map((message) => ({
      ...message,
      attachments: byMessage.get(message.id) || [],
    })) };
  });
}

export async function addCustomerAttachment(userId, ticketId, messageId, attachment) {
  if (!UUID.test(String(ticketId)) || !UUID.test(String(messageId))) {
    throw new TicketAttachmentError("ATTACHMENT_MESSAGE_INVALID", "Dosya hedefi geçersiz", 404);
  }
  return withUser(userId, async (tx) => {
    const [ticket] = await tx`
      SELECT id, status FROM tickets
      WHERE id = ${ticketId} AND user_id = ${userId}
      FOR UPDATE
    `;
    if (!ticket || ticket.status === "CLOSED") {
      throw new TicketAttachmentError("TICKET_NOT_REPLYABLE", "Talebe dosya eklenemiyor", 409);
    }
    const [message] = await tx`
      SELECT id FROM ticket_messages
      WHERE id = ${messageId} AND ticket_id = ${ticketId}
        AND sender_id = ${userId} AND sender_role = 'CUSTOMER'
    `;
    if (!message) {
      throw new TicketAttachmentError("ATTACHMENT_MESSAGE_INVALID", "Dosya yalnız kendi mesajınıza eklenebilir", 404);
    }
    const [usage] = await tx`
      SELECT
        count(*) FILTER (WHERE message_id = ${messageId})::integer AS message_count,
        COALESCE(sum(size_bytes), 0)::bigint AS ticket_bytes
      FROM ticket_attachments WHERE ticket_id = ${ticketId}
    `;
    if (Number(usage.message_count) >= TICKET_ATTACHMENT_MAX_PER_MESSAGE) {
      throw new TicketAttachmentError("ATTACHMENT_COUNT_EXCEEDED", "Bir mesaja en fazla 3 dosya eklenebilir", 409);
    }
    if (Number(usage.ticket_bytes) + attachment.buffer.length > TICKET_ATTACHMENT_MAX_TICKET_BYTES) {
      throw new TicketAttachmentError("ATTACHMENT_TICKET_LIMIT", "Talebin toplam dosya sınırı aşıldı", 413);
    }
    const [stored] = await tx`
      INSERT INTO ticket_attachments (
        ticket_id, message_id, uploader_id, filename, mime_type,
        size_bytes, sha256, scan_engine, content
      ) VALUES (
        ${ticketId}, ${messageId}, ${userId}, ${attachment.filename}, ${attachment.mimeType},
        ${attachment.buffer.length}, ${attachment.sha256}, ${attachment.scanEngine}, ${attachment.buffer}
      )
      RETURNING id, ticket_id, message_id, filename, mime_type, size_bytes, sha256, created_at
    `;
    return stored;
  });
}

export async function findCustomerAttachment(userId, ticketId, attachmentId) {
  if (!UUID.test(String(ticketId)) || !UUID.test(String(attachmentId))) return null;
  return withUser(userId, async (tx) => {
    const [attachment] = await tx`
      SELECT id, ticket_id, message_id, filename, mime_type, size_bytes, sha256, content
      FROM ticket_attachments
      WHERE id = ${attachmentId} AND ticket_id = ${ticketId}
    `;
    return attachment || null;
  });
}

export async function createTicket(userId, input, { customerEmail } = {}) {
  const normalizedInput = normalizeLegacyFeedback(input);
  const department = clean(normalizedInput.department).toUpperCase();
  const priority = clean(normalizedInput.priority || "NORMAL").toUpperCase();
  const subject = clean(normalizedInput.subject);
  const body = validateBody(normalizedInput.message);
  const serviceId = normalizedInput.serviceId ? clean(normalizedInput.serviceId) : null;
  const deploymentId = normalizedInput.deploymentId ? clean(normalizedInput.deploymentId) : null;
  if (!DEPARTMENTS.has(department)) throw new TicketError("TICKET_DEPARTMENT_INVALID");
  if (!PRIORITIES.has(priority)) throw new TicketError("TICKET_PRIORITY_INVALID");
  if (subject.length < 3 || subject.length > 160) throw new TicketError("TICKET_SUBJECT_INVALID");
  if ((serviceId && !UUID.test(serviceId)) || (deploymentId && !UUID.test(deploymentId))) {
    throw new TicketError("TICKET_RESOURCE_INVALID");
  }

  const id = await withUser(userId, async (tx) => {
    const [row] = await tx`
      SELECT ticket_create(${userId}, ${department}, ${priority}, ${subject}, ${body}, ${serviceId}, ${deploymentId}) AS id
    `;
    return row.id;
  });
  const ticket = await findTicket(userId, id);
  void sendAdminTicketActivityMail({
    ticket,
    customerEmail,
    activity: "CREATED",
    message: body,
  }).catch((error) => console.error(`[ticket] yeni talep yönetici e-postası gönderilemedi: ${error.message}`));
  return ticket;
}

export async function addCustomerReply(userId, ticketId, value, { customerEmail } = {}) {
  if (!UUID.test(String(ticketId))) throw new TicketError("TICKET_NOT_REPLYABLE");
  const body = validateBody(value);
  const ok = await withUser(userId, async (tx) => {
    const [row] = await tx`SELECT ticket_add_customer_reply(${ticketId}, ${userId}, ${body}) AS ok`;
    return row.ok;
  });
  if (!ok) throw new TicketError("TICKET_NOT_REPLYABLE");
  const ticket = await findTicket(userId, ticketId);
  void sendAdminTicketActivityMail({
    ticket,
    customerEmail,
    activity: "CUSTOMER_REPLY",
    message: body,
  }).catch((error) => console.error(`[ticket] müşteri yanıtı yönetici e-postası gönderilemedi: ${error.message}`));
  return ticket;
}

export async function adminListTickets({ status = null, limit = 100 } = {}) {
  if (status && !STATUSES.has(status)) throw new TicketError("TICKET_STATUS_INVALID");
  return sql`SELECT * FROM admin_list_tickets(${status}, ${limit})`;
}

export async function adminFindTicket(ticketId) {
  if (!UUID.test(String(ticketId))) return null;
  // Üç sorgu birbirine bağlı değil: ardışık beklemek üç gidiş-dönüş demekti. Talep yoksa
  // (nadir) iki boş sorgu boşa gider; okuma olduğu için zararsız.
  const [[ticket], messages, attachments] = await Promise.all([
    sql`SELECT * FROM admin_get_ticket(${ticketId})`,
    sql`SELECT * FROM admin_get_ticket_messages(${ticketId})`,
    sql`SELECT * FROM admin_list_ticket_attachments(${ticketId})`,
  ]);
  if (!ticket) return null;
  const byMessage = new Map();
  for (const attachment of attachments) {
    const list = byMessage.get(attachment.message_id) || [];
    list.push(attachment);
    byMessage.set(attachment.message_id, list);
  }
  return { ...ticket, messages: messages.map((message) => ({
    ...message,
    attachments: byMessage.get(message.id) || [],
  })) };
}

export async function adminFindAttachment(ticketId, attachmentId) {
  if (!UUID.test(String(ticketId)) || !UUID.test(String(attachmentId))) return null;
  const [attachment] = await sql`SELECT * FROM admin_get_ticket_attachment(${ticketId}, ${attachmentId})`;
  return attachment || null;
}

export async function addAdminReply(adminId, ticketId, value, { theme } = {}) {
  if (!UUID.test(String(ticketId))) throw new TicketError("TICKET_NOT_REPLYABLE");
  const body = validateBody(value);
  const [row] = await sql`SELECT admin_ticket_reply(${ticketId}, ${adminId}, ${body}) AS ok`;
  if (!row.ok) throw new TicketError("TICKET_NOT_REPLYABLE");
  const ticket = await adminFindTicket(ticketId);
  // Yanıt veritabanına yazıldı; e-posta bildirimi yanıtı BEKLETMEZ. SMTP el sıkışması
  // (havuz boşken ya da SES yavaşken) saniyeler sürebiliyor ve yönetici "Gönder"de takılıyordu.
  // Hata zaten yutuluyordu (yalnız günlüğe yazılır); davranış değişmez, sadece beklenmez.
  void sendTicketReplyMail({
    to: ticket.user_email,
    ticket,
    reply: body,
    theme,
  }).catch((error) => console.error(`[ticket] yanıt e-postası gönderilemedi: ${error.message}`));
  return ticket;
}

export async function setAdminTicketStatus(ticketId, value) {
  if (!UUID.test(String(ticketId))) throw new TicketError("TICKET_NOT_FOUND");
  const status = clean(value).toUpperCase();
  if (!STATUSES.has(status)) throw new TicketError("TICKET_STATUS_INVALID");
  const [row] = await sql`SELECT admin_ticket_set_status(${ticketId}, ${status}) AS ok`;
  if (!row.ok) throw new TicketError("TICKET_NOT_FOUND");
  return adminFindTicket(ticketId);
}
