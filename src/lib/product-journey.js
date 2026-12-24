import {MEASUREMENT_POLICY_VERSION,measurementAllowedForUser} from "./measurement-consent.js";
import crypto from "crypto";
import sql from "../config/db.js";
import { reportDays } from "./report-query.js";

export const PRODUCT_JOURNEY_STEPS = Object.freeze([
  "landing", "pricing", "registration", "registration_submit",
  "email_verification", "sign_in", "dashboard", "profile", "order",
  "plan_selection", "service_creation", "invoice", "payment",
  "source_connection", "repository_selection", "deployment_setup",
  "deployment_creation", "build_start", "first_live_deploy", "return_visit",
  // 2026-12-08: para ve sürtünme anları (ürün içi tepki ölçümü). Yalnız bu sürümden sonraki rızada kaydedilir.
  "upgrade_prompt", "limit_warning", "checkout", "cancellation", "friction",
]);

export const PRODUCT_JOURNEY_STATES = Object.freeze([
  "entered", "attempted", "completed", "failed", "left",
]);
export const PRODUCT_REGISTRATION_FEEDBACK_REASONS = Object.freeze([
  "price", "unclear", "trust", "missing_feature", "technical", "not_ready", "other",
]);

const stepSet = new Set(PRODUCT_JOURNEY_STEPS);
const stateSet = new Set(PRODUCT_JOURNEY_STATES);
const feedbackReasonSet = new Set(PRODUCT_REGISTRATION_FEEDBACK_REASONS);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class ProductJourneyError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function validateJourneyEvent(input) {
  if (!input || input.consent !== true || input.policyVersion !== MEASUREMENT_POLICY_VERSION) {
    throw new ProductJourneyError("MEASUREMENT_CONSENT_REQUIRED", "Measurement consent is required");
  }
  if (!uuid.test(String(input.id || "")) || !uuid.test(String(input.sessionId || ""))) {
    throw new ProductJourneyError("JOURNEY_ID_INVALID", "Event and session IDs must be UUIDs");
  }
  if (!stepSet.has(input.step) || !stateSet.has(input.state)) {
    throw new ProductJourneyError("JOURNEY_EVENT_INVALID", "Unknown journey step or state");
  }
  const duration = input.durationMs;
  if (duration !== undefined && duration !== null && (
    !Number.isInteger(duration) || duration < 0 || duration > 3_600_000
  )) {
    throw new ProductJourneyError("JOURNEY_DURATION_INVALID", "Duration is out of range");
  }
  return {
    id: input.id,
    sessionId: input.sessionId,
    step: input.step,
    state: input.state,
    durationMs: duration ?? null,
  };
}

export async function recordJourneyEvent(input, userId = null, source = "browser") {
  const event = source === "browser"
    ? validateJourneyEvent(input)
    : {
        id: input.id || crypto.randomUUID(),
        sessionId: input.sessionId || crypto.randomUUID(),
        step: input.step,
        state: input.state || "completed",
        durationMs: input.durationMs ?? null,
      };
  if (!stepSet.has(event.step) || !stateSet.has(event.state)) return false;

  await sql`SELECT journey_record_event(
    ${event.id}, ${event.sessionId}, ${userId}, ${event.step}, ${event.state},
    ${event.durationMs}, ${source}
  )`;
  return true;
}

export async function recordRegistrationFeedback(input) {
  if (!input || !uuid.test(String(input.id || "")) || !feedbackReasonSet.has(input.reason)) {
    throw new ProductJourneyError("REGISTRATION_FEEDBACK_INVALID", "Invalid registration feedback");
  }
  await sql`SELECT product_record_registration_feedback(${input.id}, ${input.reason})`;
  return true;
}

/** Ölçüm hiçbir zaman ürünün asıl işini engellemez. */
export function recordServerJourney(userId, step, state = "completed") {
  void measurementAllowedForUser(userId).then(allowed=>allowed?recordJourneyEvent({step,state},userId,"server"):false).catch((error) => {
    console.warn(`[journey] ${step}/${state} kaydedilemedi: ${error.message}`);
  });
}

export async function productJourneyReport(requestedDays, adminId) {
  const days = reportDays(requestedDays);
  const since = new Date(Date.now() - days * 86_400_000);
  const [row, marketingRow, feedbackRow] = await Promise.all([
    sql`SELECT journey_admin_report(${adminId}, ${since}) AS report`,
    sql`SELECT admin_marketing_attribution_report(${adminId}, ${since}) AS report`,
    sql`SELECT admin_registration_feedback_report(${adminId}, ${since}) AS report`,
  ]).then(([journeyRows, marketingRows, feedbackRows]) => [journeyRows[0], marketingRows[0], feedbackRows[0]]);
  const { counts, durations, stuck } = row.report;
  const byStep = new Map(counts.map((row) => [row.step, row]));
  const byDuration = new Map(durations.map((row) => [row.step, row.median_duration_ms]));
  const steps = PRODUCT_JOURNEY_STEPS.map((step, index) => {
    const row = byStep.get(step) || { entered: 0, attempted: 0, completed: 0, failed: 0 };
    const audience = Math.max(row.entered, row.attempted, row.completed, row.failed);
    return {
      index: index + 1,
      step,
      entered: row.entered,
      attempted: row.attempted,
      completed: row.completed,
      failed: row.failed,
      completionRate: audience ? Math.round((row.completed / audience) * 1000) / 10 : 0,
      medianDurationMs: byDuration.get(step) ?? null,
    };
  });
  return {
    days,
    generatedAt: new Date().toISOString(),
    steps,
    attribution: marketingRow.report,
    exitFeedback: feedbackRow.report,
    stuckUsers: stuck.map((row) => ({
      userId: row.user_id,
      email: row.email,
      name: [row.name, row.surname].filter(Boolean).join(" ") || null,
      step: row.step,
      state: row.state,
      lastEventAt: row.occurred_at,
      minutesSinceLastEvent: Math.max(0, Math.floor((Date.now() - new Date(row.occurred_at).getTime()) / 60_000)),
    })),
  };
}

export async function pruneProductJourney() {
  await sql`SELECT journey_prune_events()`;
}
