/**
 * Veyra SSE akışını istemciye geçirmeden önce süzer (docs/veyra-ask.md).
 *
 * İstemciye YALNIZCA Veyra'nın şu altı olayı, ADLARIYLA ve yalnız bilinen alanlarıyla gider (eşleme yok):
 *   text_delta  { text }
 *   tool_start  { id, name, projectName? }
 *   tool_end    { id, name, ok }
 *   notice      { code }
 *   error       { code }
 *   done        { stopReason }
 *   action_proposed { action: { id, kind:"deploy", projects:[{ id, name }], reason, expiresAt } }
 * Başka her olay (diğer action_*, bilinmeyenler) ve her bilinmeyen alan (turnId dahil) düşer.
 *
 * action_proposed yalnız bir ÖNERİDİR: hiçbir şey çalıştırmaz. Panel bunu onay kartı olarak gösterir;
 * dağıtım yalnız kullanıcı karttaki düğmeye basınca, panelin kendi oturumuyla mevcut
 * POST /api/deployments/:id/deploy ucundan yapılır (sahiplik ve sınırlar o uçta uygulanır).
 */

export const MAX_EVENT_CHARS = 64 * 1024;
export const MAX_TEXT_CHARS = 8_000;
const CODE_SHAPE = /^[a-z0-9_.-]{1,64}$/i;
const ID_SHAPE = /^[A-Za-z0-9_.:-]{1,100}$/;
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_ACTION_PROJECTS = 10;
const MAX_REASON_CHARS = 300;
const MAX_PROJECT_NAME_CHARS = 120;
const ACTION_KINDS = new Set(["deploy"]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;

export class SseOverflowError extends Error {
  constructor() {
    super("SSE_EVENT_TOO_LARGE");
    this.name = "SseOverflowError";
  }
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const code = (value) => (typeof value === "string" && CODE_SHAPE.test(value) ? value : null);

const text = (raw) => (typeof raw.text === "string" && raw.text !== "" ? raw.text.slice(0, MAX_TEXT_CHARS) : null);

function toolEvent(raw) {
  const name = code(raw.name);
  const id = typeof raw.id === "string" && ID_SHAPE.test(raw.id) ? raw.id : null;
  if (!name || !id) return null;
  if (raw.type === "tool_end") return typeof raw.ok === "boolean" ? { type: "tool_end", id, name, ok: raw.ok } : null;
  const event = { type: "tool_start", id, name };
  if (typeof raw.projectName === "string") {
    const projectName = raw.projectName.replace(CONTROL_CHARS, " ").trim().slice(0, 120);
    if (projectName) event.projectName = projectName;
  }
  return event;
}

const plainText = (value, max) => (typeof value === "string" ? value.replace(CONTROL_CHARS, " ").trim().slice(0, max) : "");

/** Dağıtım önerisi: alanlar tek tek doğrulanıp yeniden kurulur; tek kusurlu alan tüm olayı düşürür. */
function actionEvent(raw) {
  const action = raw.action;
  if (!isPlainObject(action) || !ACTION_KINDS.has(action.kind)) return null;
  if (typeof action.id !== "string" || !UUID_SHAPE.test(action.id)) return null;
  const list = action.projects;
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_ACTION_PROJECTS) return null;
  const projects = [];
  const seen = new Set();
  for (const item of list) {
    if (!isPlainObject(item) || typeof item.id !== "string" || !UUID_SHAPE.test(item.id)) return null;
    const id = item.id.toLowerCase();
    const name = plainText(item.name, MAX_PROJECT_NAME_CHARS);
    if (!name || seen.has(id)) return null;
    seen.add(id);
    projects.push({ id, name });
  }
  const expires = typeof action.expiresAt === "string" ? new Date(action.expiresAt).getTime() : NaN;
  if (!Number.isFinite(expires)) return null;
  return {
    type: "action_proposed",
    action: {
      id: action.id.toLowerCase(),
      kind: action.kind,
      projects,
      reason: plainText(action.reason, MAX_REASON_CHARS),
      expiresAt: new Date(expires).toISOString(),
    },
  };
}

/** Tek bir ayrıştırılmış olayı süzer; iletilmeyecekse null döner. */
export function sanitizeEvent(raw) {
  if (!isPlainObject(raw) || typeof raw.type !== "string") return null;
  switch (raw.type) {
    case "text_delta": {
      const value = text(raw);
      return value === null ? null : { type: "text_delta", text: value };
    }
    case "tool_start":
    case "tool_end":
      return toolEvent(raw);
    case "notice": {
      const value = code(raw.code);
      return value ? { type: "notice", code: value } : null;
    }
    case "error":
      return { type: "error", code: code(raw.code) ?? "internal" };
    case "done":
      return { type: "done", stopReason: code(raw.stopReason) ?? "end_turn" };
    case "action_proposed":
      return actionEvent(raw);
    default:
      return null;
  }
}

export const encodeEvent = (event) => `data: ${JSON.stringify(event)}\n\n`;

/**
 * Artımlı SSE ayrıştırıcı: parça sınırları olay ortasına düşebilir. Yalnız `data:`
 * satırları kullanılır (yorum/ping, event:, id:, retry: yok sayılır). Geçersiz JSON
 * atlanır; tek bir olay MAX_EVENT_CHARS'ı aşarsa SseOverflowError fırlatır.
 * Her çözülmüş (henüz süzülmemiş) veri nesnesi için `onData` çağrılır.
 */
export function makeSseParser(onData) {
  let pending = "";
  let carryCr = false;

  const dispatch = (frame) => {
    const data = [];
    for (const line of frame.split("\n")) {
      if (!line.startsWith("data:")) continue;
      data.push(line.slice(line.charAt(5) === " " ? 6 : 5));
    }
    if (!data.length) return;
    let parsed;
    try {
      parsed = JSON.parse(data.join("\n"));
    } catch {
      return;
    }
    onData(parsed);
  };

  return {
    push(chunk) {
      let incoming = (carryCr ? "\r" : "") + chunk;
      carryCr = incoming.endsWith("\r");
      if (carryCr) incoming = incoming.slice(0, -1);
      pending += incoming.replace(/\r\n?/g, "\n");
      let boundary = pending.indexOf("\n\n");
      while (boundary !== -1) {
        const frame = pending.slice(0, boundary);
        pending = pending.slice(boundary + 2);
        if (frame.length > MAX_EVENT_CHARS) throw new SseOverflowError();
        dispatch(frame);
        boundary = pending.indexOf("\n\n");
      }
      if (pending.length > MAX_EVENT_CHARS) throw new SseOverflowError();
    },
  };
}
