import { GLITCHTIP_TIMEOUT_MS } from "./config.js";

/**
 * GlitchTip yönetim istemcisi (Sentry uyumlu /api/0, bearer bot token).
 * - Hata ayrıntısız: kod yalnız "upstream" | "not_found" | "timeout" | "bad_response" (yanıt gövdesi, adres ve token asla hataya girmez).
 * - Zaman aşımı 8 sn, yönlendirme izlenmez (bearer başka adrese gitmesin).
 * - Alan adları camelCase/snake_case toleranslı okunur (gerçek sunucu örneği olmadan yazıldı; bkz. PROJECT_MAP).
 */
export class GlitchTipError extends Error {
  constructor(kind, status = 0) {
    super(`glitchtip_${kind}`);
    this.name = "GlitchTipError";
    this.kind = kind;
    this.status = status;
  }
}

const pick = (obj, ...names) => {
  for (const n of names) if (obj && obj[n] !== undefined && obj[n] !== null) return obj[n];
  return undefined;
};
const str = (v, max = 500) => (v === undefined || v === null ? "" : String(v).slice(0, max));
const enc = encodeURIComponent;
export const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,99}$/;
export const ISSUE_ID_RE = /^[0-9]{1,18}$/;

export function parseIssue(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  const project = o.project && typeof o.project === "object" ? o.project : {};
  const count = Number(pick(o, "count", "eventCount", "event_count"));
  return {
    id: str(pick(o, "id"), 30),
    title: str(typeof o.title === "string" ? o.title : "", 500),
    culprit: str(pick(o, "culprit"), 500),
    level: str(pick(o, "level"), 20) || "error",
    count: Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0,
    firstSeen: str(pick(o, "firstSeen", "first_seen"), 40) || null,
    lastSeen: str(pick(o, "lastSeen", "last_seen"), 40) || null,
    status: str(pick(o, "status"), 20) || "unresolved",
    type: str(pick(o, "type"), 20) || "error",
    _projectId: project.id !== undefined ? str(project.id, 30) : "",
    _projectSlug: str(pick(project, "slug"), 100),
  };
}
/** İstemciye giden beyaz liste; iç alanlar (_project*) atılır. */
export const publicIssue = ({ _projectId, _projectSlug, ...rest }) => rest;

const SENSITIVE_TAG_KEY = /(user|email|ip|cookie|auth|token|pass|secret|session|key|cred|phone)/i;

/** Son olaydan yalnız beyaz liste alanları: istek başlıkları/çerezler/kullanıcı/gövde/ortam değişkenleri GİRMEZ. */
export function parseLatestEvent(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  const entries = Array.isArray(o.entries) ? o.entries : [];
  const rawTags = Array.isArray(o.tags) ? o.tags : [];
  const tags = rawTags
    .filter((t) => t && typeof t === "object" && typeof t.key === "string" && !SENSITIVE_TAG_KEY.test(t.key))
    .slice(0, 50)
    .map((t) => ({ key: str(t.key, 100), value: str(t.value, 200) }));
  const tag = (name) => tags.find((t) => t.key === name)?.value;

  let exception = null;
  const exEntry = entries.find((e) => e?.type === "exception");
  const values = exEntry?.data?.values;
  if (Array.isArray(values) && values.length) {
    const v = values[values.length - 1] ?? {};
    const frames = Array.isArray(v?.stacktrace?.frames) ? v.stacktrace.frames : [];
    exception = {
      type: str(v.type, 200),
      value: str(v.value, 1000),
      frames: frames.slice(-100).map((f) => ({
        filename: str(pick(f, "filename", "absPath", "abs_path"), 300),
        function: str(pick(f, "function"), 200),
        lineno: Number.isFinite(Number(pick(f, "lineNo", "lineno", "line_no"))) ? Number(pick(f, "lineNo", "lineno", "line_no")) : null,
        colno: Number.isFinite(Number(pick(f, "colNo", "colno", "col_no"))) ? Number(pick(f, "colNo", "colno", "col_no")) : null,
        inApp: Boolean(pick(f, "inApp", "in_app")),
      })),
    };
  }

  let request = null;
  const reqEntry = entries.find((e) => e?.type === "request");
  if (reqEntry?.data && typeof reqEntry.data === "object") {
    // Adresin sorgu dizgesi/parçası belirteç taşıyabilir: atılır.
    const url = str(reqEntry.data.url, 500).split(/[?#]/)[0];
    request = { url, method: str(reqEntry.data.method, 10).toUpperCase() };
  }

  const release = o.release && typeof o.release === "object" ? pick(o.release, "version", "shortVersion") : o.release;
  return {
    eventId: str(pick(o, "eventID", "eventId", "event_id", "id"), 64),
    timestamp: str(pick(o, "dateCreated", "date_created", "timestamp", "dateReceived"), 40) || null,
    message: str(pick(o, "message", "title"), 1000),
    platform: str(pick(o, "platform"), 40),
    environment: str(pick(o, "environment") ?? tag("environment"), 100) || null,
    release: str(release ?? tag("release"), 200) || null,
    tags,
    request,
    exception,
  };
}

function nextCursor(linkHeader) {
  if (!linkHeader) return null;
  for (const part of String(linkHeader).split(/,(?=\s*<)/)) {
    if (!/rel="?next"?/i.test(part)) continue;
    if (/results="?false"?/i.test(part)) return null;
    const m = part.match(/cursor="([^"]{1,200})"/i);
    if (m) return m[1];
  }
  return null;
}

export function createGlitchTipClient({ adminUrl, botToken, fetchImpl = globalThis.fetch, timeoutMs = GLITCHTIP_TIMEOUT_MS }) {
  async function call(method, path, body) {
    let res;
    try {
      res = await fetchImpl(`${adminUrl}${path}`, {
        method,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: `Bearer ${botToken}`,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (error) {
      throw new GlitchTipError(error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "upstream");
    }
    if (res.status === 404) { await res.body?.cancel?.().catch(() => {}); throw new GlitchTipError("not_found", 404); }
    if (res.status === 403) {
      // Gövde yalnız sınıflandırmaya bakılır, hataya girmez. Kayıt kapalıyken GlitchTip hesabı olmayan e-postayı davet etmez.
      const text = await res.text().catch(() => "");
      throw new GlitchTipError(/only existing users may be invited/i.test(text.slice(0, 2000)) ? "registration_closed" : "upstream", 403);
    }
    if (!res.ok) { await res.body?.cancel?.().catch(() => {}); throw new GlitchTipError("upstream", res.status); }
    if (res.status === 204) return { data: null, headers: res.headers };
    try {
      const text = await res.text();
      return { data: text ? JSON.parse(text) : null, headers: res.headers };
    } catch {
      throw new GlitchTipError("bad_response", res.status);
    }
  }

  const needSlug = (value, kind) => {
    const v = String(value ?? "");
    if (!SLUG_RE.test(v)) throw new GlitchTipError("bad_response");
    return v;
  };

  return {
    async createOrganization(name) {
      const { data } = await call("POST", "/api/0/organizations/", { name });
      return { slug: needSlug(pick(data, "slug"), "org") };
    },
    async deleteOrganization(org) {
      try { await call("DELETE", `/api/0/organizations/${enc(needSlug(org))}/`); }
      catch (error) { if (error.kind !== "not_found") throw error; } // zaten yok: başarı
    },
    /**
     * Müşteriyi organizasyona yönetici (manager) olarak davet eder; 409 = zaten üye. Organizasyon sahibi (owner) rolü verilmez.
     * GlitchTip 7 şeması: takım `teamRoles[].teamSlug` ile verilir (`teams` alanı sessizce yok sayılır); bekleyen davet yeniden gönderilir.
     * Kayıt kapalı ve e-postanın GlitchTip hesabı yoksa 403 -> kind "registration_closed".
     */
    async inviteMember(org, email, team) {
      try {
        await call("POST", `/api/0/organizations/${enc(needSlug(org))}/members/`, {
          email, orgRole: "manager", teamRoles: [{ teamSlug: needSlug(team) }], sendInvite: true, reinvite: true,
        });
        return { alreadyMember: false };
      } catch (error) {
        if (error?.status === 409) return { alreadyMember: true };
        throw error;
      }
    },
    async createTeam(org, slug) {
      const { data } = await call("POST", `/api/0/organizations/${enc(org)}/teams/`, { slug });
      return { slug: needSlug(pick(data, "slug") ?? slug, "team") };
    },
    async createProject(org, team, { name, platform = "node", eventThrottleRate = 0 }) {
      const { data } = await call("POST", `/api/0/teams/${enc(org)}/${enc(team)}/projects/`, { name, platform, eventThrottleRate });
      const id = str(pick(data, "id"), 30);
      if (!/^[0-9]{1,18}$/.test(id)) throw new GlitchTipError("bad_response");
      return { id, slug: needSlug(pick(data, "slug")) };
    },
    async listKeys(org, project) {
      const { data } = await call("GET", `/api/0/projects/${enc(org)}/${enc(project)}/keys/`);
      const list = Array.isArray(data) ? data : [];
      return list.map(parseKey).filter((k) => k.public);
    },
    async createKey(org, project, { name, rateLimit }) {
      const { data } = await call("POST", `/api/0/projects/${enc(org)}/${enc(project)}/keys/`, { name, rateLimit });
      const key = parseKey(data);
      if (!key.public) throw new GlitchTipError("bad_response");
      return key;
    },
    /** Yalnız ad ve hız sınırı (GlitchTip anahtar güncellemesi isActive alanını yok sayar; askıya alma proje kısıtıyla yapılır). */
    async updateKey(org, project, keyId, { name, rateLimit }) {
      const { data } = await call("PUT", `/api/0/projects/${enc(org)}/${enc(project)}/keys/${enc(keyId)}/`, { name, rateLimit });
      return parseKey(data);
    },
    /**
     * Proje olay kısıtı: 100 = tüm olaylar reddedilir (askıya alma), 0 = tümü kabul edilir (devam).
     * PUT ad gerektirdiği için önce projenin mevcut adı okunur; yanıt farklı bir değer yansıtıyorsa hata.
     */
    async setProjectThrottle(org, project, rate) {
      if (!Number.isInteger(rate) || rate < 0 || rate > 100) throw new GlitchTipError("bad_response");
      const path = `/api/0/projects/${enc(org)}/${enc(project)}/`;
      const { data: current } = await call("GET", path);
      const name = str(pick(current, "name"), 200);
      if (!name) throw new GlitchTipError("bad_response");
      const { data } = await call("PUT", path, { name, eventThrottleRate: rate });
      const seen = pick(data, "eventThrottleRate", "event_throttle_rate");
      if (seen !== undefined && seen !== null && Number(seen) !== rate) throw new GlitchTipError("upstream", 200);
    },
    async createAlert(org, project, { name, timespanMinutes = 1, quantity = 1, url }) {
      await call("POST", `/api/0/projects/${enc(org)}/${enc(project)}/alerts/`, {
        name, timespanMinutes, quantity, uptime: false,
        alertRecipients: [{ recipientType: "webhook", url }],
      });
    },
    async listIssues(org, project, { status = "unresolved", cursor, limit = 25 } = {}) {
      const params = new URLSearchParams({ query: `is:${status}`, limit: String(limit) });
      if (cursor) params.set("cursor", cursor);
      const { data, headers } = await call("GET", `/api/0/projects/${enc(org)}/${enc(project)}/issues/?${params}`);
      return { issues: (Array.isArray(data) ? data : []).map(parseIssue), nextCursor: nextCursor(headers?.get?.("link")) };
    },
    async getIssue(org, issueId) {
      if (!ISSUE_ID_RE.test(String(issueId))) throw new GlitchTipError("not_found", 404);
      const { data } = await call("GET", `/api/0/organizations/${enc(org)}/issues/${issueId}/`);
      return parseIssue(data);
    },
    async latestEvent(org, issueId) {
      if (!ISSUE_ID_RE.test(String(issueId))) throw new GlitchTipError("not_found", 404);
      try {
        const { data } = await call("GET", `/api/0/organizations/${enc(org)}/issues/${issueId}/events/latest/`);
        return parseLatestEvent(data);
      } catch (error) {
        if (error.kind === "not_found") return null;
        throw error;
      }
    },
    async updateIssueStatus(org, issueId, status) {
      if (!ISSUE_ID_RE.test(String(issueId))) throw new GlitchTipError("not_found", 404);
      await call("PUT", `/api/0/organizations/${enc(org)}/issues/${issueId}/`, { status });
    },
  };
}

function parseKey(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  const dsn = o.dsn && typeof o.dsn === "object" ? o.dsn : {};
  const active = pick(o, "isActive", "is_active");
  return {
    id: str(pick(o, "id"), 64),
    public: str(pick(o, "public", "publicKey", "public_key") ?? dsn.public, 64),
    name: str(o.name, 100),
    isActive: typeof active === "boolean" ? active : true,
  };
}
