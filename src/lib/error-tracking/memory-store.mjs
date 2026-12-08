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
    async pendingList() { return [...pending.entries()].map(([org_slug, attempts]) => ({ org_slug, attempts })); },
    async pendingDone(org) { pending.delete(org); },
    async pendingAttempt(org) { pending.set(org, (pending.get(org) ?? 0) + 1); },
  };
}
