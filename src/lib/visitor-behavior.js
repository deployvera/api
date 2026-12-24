import { MEASUREMENT_POLICY_VERSION } from "./measurement-consent.js";

/** Yalnız bu olay türleri ve alanlar kabul edilir; serbest metin/payload yoktur. */
export const BEHAVIOR_EVENT_TYPES = Object.freeze(["page_view", "page_leave", "click", "goal"]);
export const BEHAVIOR_MAX_BATCH = 50;
export const BEHAVIOR_DEVICES = Object.freeze(["mobile", "tablet", "desktop"]);
export const BEHAVIOR_GOALS = Object.freeze(["signup_completed"]);

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const typeSet = new Set(BEHAVIOR_EVENT_TYPES);
const deviceSet = new Set(BEHAVIOR_DEVICES);
const goalSet = new Set(BEHAVIOR_GOALS);
// Kimlik doğrulama sayfaları ve panel/yönetim yolları hiç kaydedilmez (/register sayfa görüntüleme için serbesttir).
const SENSITIVE_PATH = /^\/(?:login|verify-otp|forgot-password|reset-password|clientarea|tiramisu)(?:\/|$)/i;
// data-track değeri veya kısa CSS seçici; serbest metin içermez.
const ELEMENT = /^[a-z0-9._#:>\- \[\]=~]{1,80}$/i;
const TOKEN = /^[a-z0-9._-]{1,80}$/i;

export class BehaviorError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export const behaviorEnabled = (env = process.env) => String(env.VISITOR_BEHAVIOR_ENABLED || "").toLowerCase() === "true";

const intIn = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const optToken = (value, max = 80) => {
  if (value === undefined || value === null || value === "") return null;
  return typeof value === "string" && value.length <= max && TOKEN.test(value) ? value : undefined;
};

export function cleanPath(raw) {
  if (typeof raw !== "string") return null;
  const path = raw.split(/[?#]/, 1)[0];
  if (!path.startsWith("/") || path.length > 200 || SENSITIVE_PATH.test(path)) return null;
  return path;
}

export function validateBehaviorBatch(input) {
  if (!input || input.consent !== true || input.policyVersion !== MEASUREMENT_POLICY_VERSION) {
    throw new BehaviorError("MEASUREMENT_CONSENT_REQUIRED", "Measurement consent is required");
  }
  if (!uuid.test(String(input.sessionId || ""))) throw new BehaviorError("BEHAVIOR_SESSION_INVALID", "Session ID must be a UUID");
  if (!Array.isArray(input.events) || input.events.length === 0 || input.events.length > BEHAVIOR_MAX_BATCH) {
    throw new BehaviorError("BEHAVIOR_BATCH_INVALID", "Batch size is out of range");
  }
  const events = [];
  for (const e of input.events) {
    if (!e || !uuid.test(String(e.id || "")) || !typeSet.has(e.type)) throw new BehaviorError("BEHAVIOR_EVENT_INVALID", "Unknown event");
    const path = cleanPath(e.path);
    if (!path) continue; // hassas/yönetim yolları sessizce atlanır
    const row = {
      id: e.id, session_id: input.sessionId, event_type: e.type, path, element: null,
      x_pct: null, y_pct: null, depth_pct: null, duration_ms: null,
      device: deviceSet.has(e.device) ? e.device : "desktop",
      is_returning: e.returning === true, referrer_host: null, source: null, medium: null, campaign: null, lang: null,
    };
    if (e.type === "click") {
      if (typeof e.element !== "string" || !ELEMENT.test(e.element)) throw new BehaviorError("BEHAVIOR_ELEMENT_INVALID", "Invalid element id");
      if (!intIn(e.x, 0, 100) || !intIn(e.y, 0, 100)) throw new BehaviorError("BEHAVIOR_POSITION_INVALID", "Position out of range");
      row.element = e.element; row.x_pct = e.x; row.y_pct = e.y;
    } else if (e.type === "goal") {
      if (!goalSet.has(e.element)) throw new BehaviorError("BEHAVIOR_GOAL_INVALID", "Unknown goal");
      row.element = e.element;
    } else if (e.type === "page_leave") {
      if (!intIn(e.durationMs, 0, 3_600_000) || !intIn(e.depth, 0, 100)) throw new BehaviorError("BEHAVIOR_DURATION_INVALID", "Duration or depth out of range");
      row.duration_ms = e.durationMs; row.depth_pct = e.depth;
    } else {
      const ref = optToken(e.referrerHost, 120), src = optToken(e.source), med = optToken(e.medium), camp = optToken(e.campaign, 120), lang = optToken(e.lang, 12);
      if ([ref, src, med, camp, lang].includes(undefined)) throw new BehaviorError("BEHAVIOR_SOURCE_INVALID", "Invalid source fields");
      Object.assign(row, { referrer_host: ref, source: src, medium: med, campaign: camp, lang });
    }
    events.push(row);
  }
  return events;
}
