import sql from "../config/db.js";
import { withUser } from "./db-context.js";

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
  `);
}

export async function findTicket(userId, ticketId) {
  if (!UUID.test(String(ticketId))) return null;
  return withUser(userId, async (tx) => {
    if (!ticket) return null;
  });
}

  if (!DEPARTMENTS.has(department)) throw new TicketError("TICKET_DEPARTMENT_INVALID");
  if (!PRIORITIES.has(priority)) throw new TicketError("TICKET_PRIORITY_INVALID");
  if (subject.length < 3 || subject.length > 160) throw new TicketError("TICKET_SUBJECT_INVALID");

  const id = await withUser(userId, async (tx) => {
    return row.id;
  });
}

  if (!UUID.test(String(ticketId))) throw new TicketError("TICKET_NOT_REPLYABLE");
  const body = validateBody(value);
  const ok = await withUser(userId, async (tx) => {
    const [row] = await tx`SELECT ticket_add_customer_reply(${ticketId}, ${userId}, ${body}) AS ok`;
    return row.ok;
  });
  if (!ok) throw new TicketError("TICKET_NOT_REPLYABLE");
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
