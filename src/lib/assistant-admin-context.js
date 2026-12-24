import { redactForAssistant } from "./assistant-redaction.js";

/**
 * Veyra yönetici bağlamı: GET /api/assistant/v1/admin/context (yalnız platform jetonu, salt okunur).
 *
 * Yönetici panelinden açılan Veyra oturumu platform geneli sorulara ("kaç müşterimiz var",
 * "hangi deploy'lar düşük", "ödenmemiş faturalar") bu tek özetle cevap verir. Kurallar:
 *  - Her bölüm açık bir alan listesiyle yeni nesne kurar; sonradan eklenen sütunlar sızmaz.
 *  - Parola, oturum, jeton, env değeri ve depo adresi hiç okunmaz; hata metni/konu maskelenir ve kısaltılır.
 *  - Bir kaynak çökerse o bölüm boş gelir ve `unavailable` içinde adı geçer (hata ayrıntısı yok).
 * Ülke dağılımı yönetici "Kitle" raporundan (admin_audience_report) gelir; adminId platform jetonunun sahibidir.
 * Kaynak `source` ile enjekte edilir (assistant-data.js: adminContextData); bu dosya veritabanına bağlanmaz.
 */

export const ADMIN_CONTEXT_LIMITS = Object.freeze({ users: 15, failed: 10, tickets: 10, invoices: 10, months: 6, countries: 10 });
const SCAN = { users: 15, deployments: 500, tickets: 50, invoices: 100 };
const MAX_TEXT = 200;
const MAX_SUBJECT = 120;
const FAILED_STATUS = /FAIL|ERROR|CRASH/i;
const CLOSED_TICKET = /CLOSED|RESOLVED/i;
const UNPAID_INVOICE = /UNPAID|OVERDUE|PENDING/i;
const COUNT_FIELDS = Object.freeze({
  users: "users", activeUsers: "active_users", pendingUsers: "pending_users", suspendedUsers: "suspended_users",
  newUsers30d: "new_users_30d", services: "services", activeServices: "active_services", pendingServices: "pending_services",
  deployments: "deployments", liveDeployments: "live_deployments", buildingDeployments: "building_deployments",
  failedDeployments: "failed_deployments", invoices: "invoices", unpaidInvoices: "unpaid_invoices",
  overdueInvoices: "overdue_invoices", revenueMonth: "revenue_month", revenueTotal: "revenue_total", outstanding: "outstanding",
  revenueMonthUsd: "revenue_month_usd", revenueTotalUsd: "revenue_total_usd", outstandingUsd: "outstanding_usd",
  revenueMonthEur: "revenue_month_eur", revenueTotalEur: "revenue_total_eur", outstandingEur: "outstanding_eur",
});

const iso = (value) => {
  const time = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};
const num = (value) => {
  const number = value === null || value === undefined || value === "" ? NaN : Number(value);
  return Number.isFinite(number) ? number : null;
};
const str = (value) => (typeof value === "string" && value ? value : null);
const clip = (value, max) => {
  const text = str(value);
  return text ? redactForAssistant(text).replace(/\s+/g, " ").trim().slice(0, max) : null;
};
const fullName = (row) => [str(row.name), str(row.surname)].filter(Boolean).join(" ") || null;

const toCounts = (row = {}) =>
  Object.fromEntries(Object.entries(COUNT_FIELDS).map(([key, column]) => [key, num(row[column])]).filter(([, v]) => v !== null));

const toUser = (row) => ({
  email: str(row.email), name: fullName(row), role: str(row.role), status: str(row.status),
  emailVerified: row.email_verified === true, services: num(row.service_count),
  createdAt: iso(row.created_at), lastActiveAt: iso(row.last_active_at ?? row.last_login_at),
});

const toFailedDeployment = (row) => ({
  name: str(row.name), owner: str(row.user_email), status: str(row.status), plan: str(row.plan_id),
  lastError: clip(row.last_error, MAX_TEXT), lastDeployedAt: iso(row.last_deployed_at),
});

const toTicket = (row) => ({
  number: num(row.number), owner: str(row.user_email), subject: clip(row.subject, MAX_SUBJECT),
  priority: str(row.priority), status: str(row.status), department: str(row.department), updatedAt: iso(row.updated_at),
});

const toInvoice = (row) => ({
  number: str(row.number), owner: str(row.user_email), status: str(row.status),
  total: num(row.total), currency: str(row.currency), dueAt: iso(row.due_at),
});

const toCountry = (row) => ({
  country: str(row.country_name) ?? str(row.country_code), users: num(row.users), verified: num(row.verified),
  activeServices: num(row.active_services), requests: num(row.requests),
});

const toRevenue = (row) => ({
  month: iso(row.month)?.slice(0, 7) ?? null, currency: str(row.currency), paidTotal: num(row.paid_total), invoices: num(row.invoice_count),
});

const SECTIONS = {
  counts: async (source) => toCounts(await source.counts()),
  countries: async (source, adminId) => {
    const report = await source.audience(adminId);
    const rows = Array.isArray(report?.byCountry) ? report.byCountry : [];
    return [...rows].sort((a, b) => (num(b.users) ?? 0) - (num(a.users) ?? 0)).slice(0, ADMIN_CONTEXT_LIMITS.countries).map(toCountry);
  },
  revenueMonths: async (source) => (await source.revenueMonths(ADMIN_CONTEXT_LIMITS.months)).slice(0, ADMIN_CONTEXT_LIMITS.months).map(toRevenue),
  recentUsers: async (source) => (await source.listUsers(SCAN.users)).slice(0, ADMIN_CONTEXT_LIMITS.users).map(toUser),
  failedDeployments: async (source) => (await source.listDeployments(SCAN.deployments))
    .filter((row) => FAILED_STATUS.test(String(row.status ?? ""))).slice(0, ADMIN_CONTEXT_LIMITS.failed).map(toFailedDeployment),
  openTickets: async (source) => (await source.listTickets(SCAN.tickets))
    .filter((row) => !CLOSED_TICKET.test(String(row.status ?? ""))).slice(0, ADMIN_CONTEXT_LIMITS.tickets).map(toTicket),
  unpaidInvoices: async (source) => (await source.listInvoices(SCAN.invoices))
    .filter((row) => row.is_sandbox !== true && UNPAID_INVOICE.test(String(row.status ?? "")))
    .slice(0, ADMIN_CONTEXT_LIMITS.invoices).map(toInvoice),
};

/** Yönetici özeti; bölümler bağımsız okunur, çöken bölüm boş döner. */
export async function buildAdminContext(source, now = Date.now(), logger = console, adminId = null) {
  const names = Object.keys(SECTIONS);
  const settled = await Promise.allSettled(names.map((name) => SECTIONS[name](source, adminId)));
  const context = { generatedAt: new Date(now).toISOString(), unavailable: [] };
  settled.forEach((result, index) => {
    const name = names[index];
    if (result.status === "fulfilled") {
      context[name] = result.value;
      return;
    }
    context[name] = name === "counts" ? {} : [];
    context.unavailable.push(name);
    logger.error?.(`[assistant-admin] ${name} okunamadı:`, result.reason?.code || "UNKNOWN");
  });
  return context;
}
