import sql from "../config/db.js";


/** Marketing telemetry is useful but must never block signup or deployment. */
export async function captureAttribution(userId, input = {}) {
  try {
    await sql`SELECT marketing_capture_attribution(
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
