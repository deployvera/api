/**
 * Hata takibi eşlemesi (db/229): yalnız SECURITY DEFINER fonksiyonları, yalnız kullanıcı bağlamı olmayan (sunucu) oturum.
 * Organizasyon/proje BURADAN okunur; istemciden asla alınmaz. Kiracı denetimi çağıranda (findService, RLS) yapılır.
 */
export function createErrorTrackingStore(sql) {
  return {
    async get(serviceId) {
      return (await sql`SELECT * FROM error_tracking_get(${serviceId}::uuid)`)[0] ?? null;
    },
    async create(serviceId, { orgSlug, teamSlug, projectSlug, projectId, keyPublic }) {
      return (await sql`SELECT * FROM error_tracking_create(${serviceId}::uuid, ${orgSlug}, ${teamSlug}, ${projectSlug}, ${projectId}, ${keyPublic})`)[0] ?? null;
    },
    async setStatus(serviceId, status) {
      await sql`SELECT error_tracking_set_status(${serviceId}::uuid, ${status})`;
    },
    async delete(serviceId) {
      const [row] = await sql`SELECT error_tracking_delete(${serviceId}::uuid) AS org`;
      return row?.org ?? null;
    },
    async lookupProject(org, project) {
      return sql`SELECT * FROM error_tracking_lookup_project(${org ?? null}, ${project ?? null})`;
    },
    async reconcileCandidates(limit = 200) {
      return sql`SELECT * FROM error_tracking_reconcile_candidates(${limit})`;
    },
    /** Uyarı yoklaması (db/231): yalnız etkin satırlar, sahibin e-postasıyla; en eski imleç önce. */
    async alertCandidates(limit = 200) {
      return sql`SELECT * FROM error_tracking_alert_candidates(${limit})`;
    },
    async setAlertCursor(serviceId, iso) {
      await sql`SELECT error_tracking_set_alert_cursor(${serviceId}::uuid, ${iso}::timestamptz)`;
    },
    async pendingList(limit = 20) {
      return sql`SELECT * FROM error_tracking_pending_list(${limit})`;
    },
    async pendingDone(org) {
      await sql`SELECT error_tracking_pending_done(${org})`;
    },
    async pendingAttempt(org) {
      await sql`SELECT error_tracking_pending_attempt(${org})`;
    },
  };
}
