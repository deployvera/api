import sql from "../config/db.js";

const label = (value) => {
  const clean = typeof value === "string" ? value.trim() : "";
  return /^[a-z0-9._-]{1,80}$/i.test(clean) ? clean : "";
};
const noteLabel = (value) => {
  const clean = typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim()
    : "";
  return clean.slice(0, 80);
};
const landingPath = (value) => {
  const clean = typeof value === "string" ? value.trim() : "";
  return clean.startsWith("/") && !/[?#\s]/.test(clean) ? clean.slice(0, 500) : "";
};

/** Marketing telemetry is useful but must never block signup or deployment. */
export async function captureAttribution(userId, input = {}) {
  try {
    await sql`SELECT marketing_capture_attribution(
      ${userId}, ${label(input.source)}, ${label(input.medium)}, ${noteLabel(input.campaign)},
      ${label(input.content)}, ${noteLabel(input.term)}, ${landingPath(input.landingPath)}
    )`;
  } catch (error) {
    console.warn(`[marketing] attribution kaydedilemedi: ${error.message}`);
  }
}

export async function recordMarketingEvent(userId, eventName, entityId = null) {
  try {
    await sql`SELECT marketing_record_event(${userId}, ${eventName}, ${entityId})`;
  } catch (error) {
    console.warn(`[marketing] ${eventName} kaydedilemedi: ${error.message}`);
  }
}
