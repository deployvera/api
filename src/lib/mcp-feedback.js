import { createHash } from "node:crypto";
import { withUser } from "./db-context.js";
import { sendAdminTicketActivityMail } from "./mailer.js";
import { findTicket } from "./tickets.js";

export const FEEDBACK_KINDS = ["bug", "friction", "suggestion", "docs_gap", "feature_request", "praise"];
export const FEEDBACK_SEVERITIES = ["low", "medium", "high"];
const KIND_LABEL = {
  bug: "Hata", friction: "Sürtünme", suggestion: "Öneri", docs_gap: "Doküman eksiği", feature_request: "Özellik isteği", praise: "Memnuniyet",
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[A-Za-z0-9_.:-]{1,80}$/;
const LIMITS = { summary: 140, details: 4000, what_was_tried: 2000, suggestion: 2000, tool_name: 60, error_code: 80, client: 60 };

export class FeedbackError extends Error {
  constructor(code, message = code, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Sunucu tarafı savunma: istemci (MCP) zaten temizler, burada da tekrar uygulanır. */
export function redactFeedbackText(value) {
  return String(value ?? "")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted private key]")
    .replace(/\bdv[a-z]_[A-Za-z0-9_-]{8,}/gi, "[redacted DeployVera credential]")
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|glpat|xox[abp]|AKIA|AIza)[-_A-Za-z0-9]{12,}/g, "[redacted key]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted jwt]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [redacted]")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi, "$1[redacted]@")
    .replace(/\b([A-Za-z0-9_.-]*(?:password|passwd|parola|şifre|sifre|secret|token|jeton|api[_-]?key|anahtar|credential)[A-Za-z0-9_.-]*)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1$2[redacted]")
    .replace(/\b[A-Z][A-Z0-9_]{2,}=(?:"[^"]*"|'[^']*'|[^\s,;]+)/g, (m) => `${m.split("=")[0]}=[redacted]`)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[redacted email]");
}

const clean = (value, max) => redactFeedbackText(String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim()).slice(0, max);
const need = (condition, code) => { if (!condition) throw new FeedbackError(code); };

export function normalizeFeedback(input = {}) {
  need(FEEDBACK_KINDS.includes(input.kind), "FEEDBACK_KIND_INVALID");
  const severity = input.severity ?? "low";
  need(FEEDBACK_SEVERITIES.includes(severity), "FEEDBACK_SEVERITY_INVALID");
  for (const [key, max] of Object.entries(LIMITS)) {
    if (input[key] !== undefined && input[key] !== null && String(input[key]).length > max * 2) throw new FeedbackError("FEEDBACK_FIELD_TOO_LONG", `${key} too long`);
  }
  const summary = clean(input.summary, LIMITS.summary);
  const details = clean(input.details, LIMITS.details);
  need(summary.length >= 3, "FEEDBACK_SUMMARY_INVALID");
  need(details.length >= 10, "FEEDBACK_DETAILS_INVALID");
  const toolName = input.tool_name ? String(input.tool_name).trim() : null;
  const errorCode = input.error_code ? String(input.error_code).trim() : null;
  need(!toolName || CODE.test(toolName), "FEEDBACK_TOOL_INVALID");
  need(!errorCode || CODE.test(errorCode), "FEEDBACK_ERROR_CODE_INVALID");
  const client = input.client ? clean(input.client, LIMITS.client).replace(/[^\p{L}\p{N} ._/-]/gu, "") || null : null;
  const deploymentId = input.project_id ? String(input.project_id).trim() : null;
  need(!deploymentId || UUID.test(deploymentId), "FEEDBACK_PROJECT_INVALID");
  const tried = input.what_was_tried ? clean(input.what_was_tried, LIMITS.what_was_tried) : "";
  const suggestion = input.suggestion ? clean(input.suggestion, LIMITS.suggestion) : "";
  const followUp = input.can_follow_up === true;
  const body = [
    `Kaynak: DeployVera MCP, yapay zekâ geri bildirimi (${KIND_LABEL[input.kind]}, önem: ${severity})`,
    ...(client ? [`İstemci: ${client}`] : []),
    ...(toolName ? [`Araç: ${toolName}`] : []),
    ...(errorCode ? [`Hata kodu: ${errorCode}`] : []),
    `Özet: ${summary}`,
    `Detaylar:\n${details}`,
    ...(tried ? [`Denenenler:\n${tried}`] : []),
    ...(suggestion ? [`Öneri:\n${suggestion}`] : []),
    `Takip sorusu sorulabilir: ${followUp ? "evet" : "hayır"}`,
  ].join("\n\n").slice(0, 9900);
  // Aynı kullanıcı + tür + özet (+ araç/hata) için tekilleştirme anahtarı; büyük/küçük harf ve boşluk önemsiz.
  const hash = createHash("sha256")
    .update([input.kind, summary.toLowerCase().replace(/\s+/g, " "), toolName ?? "", errorCode ?? ""].join("\u0000"))
    .digest("hex");
  return {
    kind: input.kind, severity, subject: `[MCP ${KIND_LABEL[input.kind]}] ${summary}`.slice(0, 160), body,
    toolName, errorCode, client, followUp, hash, deploymentId,
  };
}

export async function submitMcpFeedback(userId, input, { customerEmail, audit } = {}) {
  const f = normalizeFeedback(input);
  let row;
  try {
    row = await withUser(userId, async (tx) => {
      const [r] = await tx`
        SELECT * FROM mcp_feedback_create(${userId}, ${f.kind}, ${f.severity}, ${f.subject}, ${f.body},
          ${f.toolName}, ${f.errorCode}, ${f.client}, ${f.followUp}, ${f.hash}, ${f.deploymentId})`;
      return r;
    });
  } catch (error) {
    if (/dağıtım bu hesaba ait değil/.test(String(error?.message))) throw new FeedbackError("FEEDBACK_PROJECT_INVALID");
    throw error;
  }
  if (!row?.ticket_id) {
    audit?.({ outcome: "RATE_LIMITED", kind: f.kind, severity: f.severity });
    throw new FeedbackError("FEEDBACK_RATE_LIMITED", "Feedback limit reached (5 per hour, 20 per day). Try again later.", 429);
  }
  const ticket = await findTicket(userId, row.ticket_id);
  if (!row.duplicate) {
    void sendAdminTicketActivityMail({ ticket, customerEmail, activity: "CREATED", message: f.body })
      .catch((error) => console.error(`[mcp-feedback] yönetici e-postası gönderilemedi: ${error.message}`));
  }
  audit?.({ outcome: row.duplicate ? "DUPLICATE" : "CREATED", kind: f.kind, severity: f.severity, ticketId: row.ticket_id });
  return { ticket, duplicate: row.duplicate === true };
}
