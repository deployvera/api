/** Testler için bellek içi store (db/229 fonksiyonlarının davranışını taklit eder). */
export function createMemoryStore({ services, users }) {
  const rows = new Map();
  const pending = new Map();
  const shape = (r) => (r ? { ...r } : null);
  return {
    rows, pending,
    async get(id) { return shape(rows.get(id)); },
    async create(id, v) {
      if (rows.has(id)) return null;
      const row = { service_id: id, org_slug: v.orgSlug, team_slug: v.teamSlug, project_slug: v.projectSlug, project_id: v.projectId, key_public: v.keyPublic, status: "active", suspended_at: null, last_alert_at: null, created_at: new Date(), updated_at: new Date() };
      rows.set(id, row);
      return shape(row);
    },
    async setStatus(id, status) {
      const r = rows.get(id);
      if (!r || r.status === status) return;
      r.status = status; r.suspended_at = status === "suspended" ? (r.suspended_at ?? new Date()) : null; r.updated_at = new Date();
    },
    async delete(id) {
      const r = rows.get(id);
      if (!r) return null;
      rows.delete(id);
      pending.set(r.org_slug, pending.get(r.org_slug) ?? 0);
      return r.org_slug;
    },
    async lookupProject(org, project) {
      return [...rows.values()]
        .filter((r) => (org == null || r.org_slug === org) && (project == null || r.project_slug === project) && (org != null || project != null))
        .slice(0, 2)
        .map((r) => {
          const s = services.get(r.service_id); const u = users.get(s.user_id);
          return { service_id: r.service_id, user_id: s.user_id, email: u.email, user_name: u.name, language: u.lang, service_label: s.label, status: r.status };
        });
    },
    async reconcileCandidates() {
      return [...rows.values()].map((r) => {
        const s = services.get(r.service_id);
        return { service_id: r.service_id, org_slug: r.org_slug, project_slug: r.project_slug, project_id: r.project_id, key_public: r.key_public, tracking_status: r.status, suspended_at: r.suspended_at,
          plan_id: s.plan_id, plan_kind: s.plan_kind ?? "CONTAINER", service_status: s.status, is_trial: s.is_trial, is_complimentary_grant: s.is_complimentary_grant ?? false, unit_price: s.unit_price, period_ends_at: s.period_ends_at };
      });
    },
    async alertCandidates(limit = 200) {
      return [...rows.values()].filter((r) => r.status === "active").map((r) => {
        const s = services.get(r.service_id); const u = users.get(s.user_id);
        return { service_id: r.service_id, org_slug: r.org_slug, project_slug: r.project_slug, user_id: s.user_id, email: u.email, language: u.lang, service_label: s.label, last_alert_at: r.last_alert_at, created_at: r.created_at };
      }).sort((a, b) => (a.last_alert_at ?? a.created_at) - (b.last_alert_at ?? b.created_at)).slice(0, limit);
    },
    async setAlertCursor(id, iso) {
      const r = rows.get(id); const t = new Date(iso);
      if (r && (!r.last_alert_at || t > r.last_alert_at)) r.last_alert_at = t;
    },
    async pendingList() { return [...pending.entries()].map(([org_slug, attempts]) => ({ org_slug, attempts })); },
    async pendingDone(org) { pending.delete(org); },
    async pendingAttempt(org) { pending.set(org, (pending.get(org) ?? 0) + 1); },
  };
}
