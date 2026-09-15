import sql from "../config/db.js";
import { withUser } from "./db-context.js";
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

function validateBody(value) {
  const body = clean(value);
  if (!body || body.length > 10000) throw new TicketError("TICKET_MESSAGE_INVALID");
  return body;
}

export async function listTickets(userId) {
    SELECT t.*, s.label AS service_label, d.name AS deployment_name,
      (SELECT count(*) FROM ticket_messages tm WHERE tm.ticket_id = t.id) AS message_count
    FROM tickets t
    LEFT JOIN services s ON s.id = t.service_id
    LEFT JOIN deployments d ON d.id = t.deployment_id
    ORDER BY t.updated_at DESC
  `);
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
  });
}

export async function createTicket(userId, input, { customerEmail } = {}) {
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
  if (!ticket) return null;
}

export async function addAdminReply(adminId, ticketId, value, { theme } = {}) {
  if (!UUID.test(String(ticketId))) throw new TicketError("TICKET_NOT_REPLYABLE");
  const body = validateBody(value);
  const [row] = await sql`SELECT admin_ticket_reply(${ticketId}, ${adminId}, ${body}) AS ok`;
  if (!row.ok) throw new TicketError("TICKET_NOT_REPLYABLE");
  const ticket = await adminFindTicket(ticketId);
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
