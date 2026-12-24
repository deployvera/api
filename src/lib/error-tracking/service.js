import { buildDsn, ingestLimitFor, RETENTION_DAYS, shortServiceId, INGEST_WINDOW_SECONDS } from "./config.js";
import { evaluateEligibility } from "./eligibility.js";
import { GlitchTipError, publicIssue, ISSUE_ID_RE } from "./client.js";

export class ErrorTrackingError extends Error {
  constructor(code, status, extra = {}) {
    super(code);
    this.name = "ErrorTrackingError";
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const STATUSES = new Set(["unresolved", "resolved", "ignored"]);
export const isIssueStatus = (v) => STATUSES.has(v);

/**
 * Hata takibi iş mantığı. `service`, findService() satırıdır (kiracı denetimi çağıranda yapılmıştır).
 * GlitchTip hataları ayrıntısız ErrorTrackingError'a (502 ERROR_TRACKING_UPSTREAM) çevrilir.
 */
export function createErrorTrackingService({ client, store, config, now = () => new Date(), logger = console }) {
  const upstream = (error) => {
    logger.warn?.(`[error-tracking] GlitchTip çağrısı başarısız (${error?.kind ?? "unknown"}${error?.status ? ` ${error.status}` : ""})`);
    return new ErrorTrackingError("ERROR_TRACKING_UPSTREAM", 502);
  };
  const wrap = async (fn) => {
    try { return await fn(); }
    catch (error) {
      if (error instanceof ErrorTrackingError) throw error;
      if (error instanceof GlitchTipError) throw upstream(error);
      throw error;
    }
  };

  function view(service, row) {
    const elig = evaluateEligibility(service, now());
    const enabled = Boolean(row);
    return {
      eligible: elig.eligible,
      reason: elig.reason,
      enabled,
      status: row ? row.status : null,
      dsn: row ? buildDsn(config, row.key_public, row.project_id) : null,
      webUrl: row ? `https://${config.publicHost}/` : null,
      ingestRateLimit: row ? ingestLimitFor(service) : null,
      retentionDays: RETENTION_DAYS,
    };
  }

  async function rollbackOrg(org) {
    if (!org) return;
    try { await client.deleteOrganization(org); }
    catch { await store.pendingAttempt(org).catch(() => {}); } // zamanlayıcı yeniden dener
  }

  return {
    view,

    async status(service) {
      return view(service, await store.get(service.id));
    },

    /** {created, view}. Zaten açıksa created=false (200). Uygun değilse ErrorTrackingError 403. */
    async enable(service) {
      const existing = await store.get(service.id);
      if (existing) return { created: false, view: view(service, existing) };
      const elig = evaluateEligibility(service, now());
      if (!elig.eligible) throw new ErrorTrackingError("ERROR_TRACKING_NOT_ELIGIBLE", 403, { reason: elig.reason });

      const short = shortServiceId(service.id);
      const limit = ingestLimitFor(service);
      let org = null;
      try {
        const o = await client.createOrganization(`DV-${short}`);
        org = o.slug;
        const team = await client.createTeam(org, `team-${short}`);
        const project = await client.createProject(org, team.slug, { name: `svc-${short}`, platform: "node", eventThrottleRate: 0 });
        // GlitchTip projeyle varsayılan bir anahtar açar; varsa onu kullan ve hız sınırını yaz, yoksa oluştur.
        const rateLimit = { count: limit.count, window: limit.windowSeconds };
        const keyName = `dv-${short}`;
        const [first] = await client.listKeys(org, project.slug);
        const key = first
          ? await client.updateKey(org, project.slug, first.id, { name: first.name || keyName, rateLimit })
          : await client.createKey(org, project.slug, { name: keyName, rateLimit });
        const keyPublic = key.public || first?.public;
        if (!keyPublic) throw new GlitchTipError("bad_response");
        // Uyarılar GlitchTip webhook'uyla değil, API tarafı yoklamayla gider (poll-alerts.js); uyarı kuralı oluşturulmaz.
        const row = await store.create(service.id, {
          orgSlug: org, teamSlug: team.slug, projectSlug: project.slug, projectId: project.id, keyPublic,
        });
        if (!row) {
          // Eşzamanlı ikinci etkinleştirme kazandı: kendi organizasyonumuzu sil, mevcut kaydı döndür.
          await rollbackOrg(org);
          const winner = await store.get(service.id);
          if (!winner) throw new ErrorTrackingError("ERROR_TRACKING_UPSTREAM", 502);
          return { created: false, view: view(service, winner) };
        }
        return { created: true, view: view(service, row) };
      } catch (error) {
        await rollbackOrg(org);
        if (error instanceof ErrorTrackingError) throw error;
        if (error instanceof GlitchTipError) throw upstream(error);
        throw error;
      }
    },

    /** Hesap e-postasını GlitchTip organizasyonuna davet eder; müşteri GlitchTip arayüzüne doğrudan girebilir. */
    async grantAccess(row, email) {
      if (typeof email !== "string" || !EMAIL_RE.test(email)) throw new ErrorTrackingError("ACCOUNT_EMAIL_INVALID", 400);
      let result;
      try { result = await client.inviteMember(row.org_slug, email, row.team_slug); }
      catch (error) {
        // GlitchTip'te kullanıcı kaydı kapalı ve bu e-postanın hesabı yok: davet edilemez, giriş de yapılamaz (bkz. OPS_RUNBOOK).
        if (error instanceof GlitchTipError && error.kind === "registration_closed") {
          logger.warn?.("[error-tracking] GlitchTip daveti reddedildi: kullanıcı kaydı kapalı (ENABLE_USER_REGISTRATION)");
          throw new ErrorTrackingError("ERROR_TRACKING_ACCESS_CLOSED", 409);
        }
        throw error instanceof GlitchTipError ? upstream(error) : error;
      }
      const { alreadyMember } = result;
      return { email, alreadyMember, url: `https://${config.publicHost}/` };
    },

    /** Satırı siler (tetikleyici kuyruğa alır); GlitchTip silme hatası isteği bloklamaz, zamanlayıcı yeniden dener. */
    async disable(serviceId) {
      const org = await store.delete(serviceId);
      if (!org) return;
      try {
        await client.deleteOrganization(org);
        await store.pendingDone(org);
      } catch {
        await store.pendingAttempt(org).catch(() => {});
      }
    },

    async listIssues(row, { status = "unresolved", cursor, limit = 25 }) {
      return wrap(async () => {
        const out = await client.listIssues(row.org_slug, row.project_slug, { status, cursor, limit });
        return { issues: out.issues.map(publicIssue), nextCursor: out.nextCursor };
      });
    },

    /** Sorunun bu servisin projesine ait olduğunu doğrular; değilse 404 (kiracılar arası erişim yok). */
    async ownedIssue(row, issueId) {
      if (!ISSUE_ID_RE.test(String(issueId))) throw new ErrorTrackingError("ISSUE_NOT_FOUND", 404);
      let issue;
      try { issue = await client.getIssue(row.org_slug, issueId); }
      catch (error) {
        if (error instanceof GlitchTipError && error.kind === "not_found") throw new ErrorTrackingError("ISSUE_NOT_FOUND", 404);
        throw error instanceof GlitchTipError ? upstream(error) : error;
      }
      const sameProject = (issue._projectId && issue._projectId === String(row.project_id))
        || (!issue._projectId && issue._projectSlug && issue._projectSlug === row.project_slug);
      if (!sameProject) throw new ErrorTrackingError("ISSUE_NOT_FOUND", 404);
      return issue;
    },

    async getIssue(row, issueId) {
      const issue = await this.ownedIssue(row, issueId);
      const latestEvent = await wrap(() => client.latestEvent(row.org_slug, issueId));
      return { issue: publicIssue(issue), latestEvent };
    },

    async setIssueStatus(row, issueId, status) {
      if (!isIssueStatus(status)) throw new ErrorTrackingError("INVALID_STATUS", 400);
      await this.ownedIssue(row, issueId);
      await wrap(() => client.updateIssueStatus(row.org_slug, issueId, status));
      const issue = await this.ownedIssue(row, issueId);
      return { issue: publicIssue(issue) };
    },
  };
}

export { INGEST_WINDOW_SECONDS };
