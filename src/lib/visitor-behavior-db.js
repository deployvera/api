import sql from "../config/db.js";
import { validateBehaviorBatch } from "./visitor-behavior.js";
import { behaviorReportQuery } from "./report-query.js";

export async function recordBehaviorBatch(input) {
  const events = validateBehaviorBatch(input);
  if (!events.length) return 0;
  // postgres.js jsonb parametresini kendisi serileştirir: JSON.stringify(...)::jsonb çift kodlanıp fonksiyonda
  // jsonb_typeof='string' olur ve satır yazılmadan 0 döner (olaylar hiç kaydedilmezdi). sql.json düz diziyi gönderir.
  const [row] = await sql`SELECT behavior_record_events(${sql.json(events)}) AS n`;
  return row.n;
}

export async function behaviorReport(requestedDays, adminId, path = null, device = null) {
  const { days, path: safePath, device: safeDevice } = behaviorReportQuery({ days: requestedDays, path, device });
  const since = new Date(Date.now() - days * 86_400_000);
  const [{ report }] = await sql`SELECT behavior_admin_report(${adminId}, ${since}, ${safePath}, ${safeDevice}) AS report`;
  return { days, generatedAt: new Date().toISOString(), ...report, firstDeploys: report?.firstDeploys ?? 0 };
}

export async function pruneBehaviorEvents() {
  await sql`SELECT behavior_prune_events()`;
}
