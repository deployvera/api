import { Router } from "express";
import { ErrorTrackingError, isIssueStatus } from "./service.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR_RE = /^[A-Za-z0-9:_=.,-]{1,200}$/;

/**
 * /services/:id/error-tracking... uçları (panel sözleşmesi; /api altına bağlanır).
 * Hepsi mevcut oturum yetkilendirmesi + servis SAHİPLİĞİ ile: başka hesabın (ya da ortak çalışanın) servisi 404 döner.
 * Organizasyon/proje yalnız store'dan okunur; istemciden hiçbir slug/proje kimliği alınmaz.
 * limiters: { create, mutate, read } (rateLimit ara katmanları; testte geçişli).
 */
export function createErrorTrackingRouter({ requireAuth, findService, resourceUserId, service, store, config, limiters }) {
  const r = Router({ caseSensitive: true, mergeParams: true });
  const noStore = (req, res, next) => { res.set("Cache-Control", "no-store"); next(); };

  const gate = (req, res, next) => (config.enabled
    ? next()
    : res.status(503).json({ status: "Error tracking unavailable", code: "ERROR_TRACKING_UNAVAILABLE" }));

  const loadService = async (req, res, next) => {
    try {
      if (!UUID_RE.test(String(req.params.id ?? ""))) return res.status(404).json({ status: "Service not found", code: "SERVICE_NOT_FOUND" });
      const owner = resourceUserId(req);
      // Yalnız hizmet sahibi (ortak çalışanlar değil); RLS ile birlikte kiracılar arası erişim imkânsız.
      if (owner !== req.user.id) return res.status(404).json({ status: "Service not found", code: "SERVICE_NOT_FOUND" });
      const current = await findService(owner, req.params.id);
      if (!current) return res.status(404).json({ status: "Service not found", code: "SERVICE_NOT_FOUND" });
      req.etService = current;
      return next();
    } catch (error) {
      return next(error);
    }
  };

  const loadTracking = async (req, res, next) => {
    try {
      const row = await store.get(req.etService.id);
      if (!row) return res.status(404).json({ status: "Error tracking is not enabled", code: "ERROR_TRACKING_NOT_ENABLED" });
      req.etRow = row;
      return next();
    } catch (error) {
      return next(error);
    }
  };

  const handle = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (error) {
      if (error instanceof ErrorTrackingError) {
        const body = { status: error.code, code: error.code, ...(error.reason ? { reason: error.reason } : {}) };
        return res.status(error.status).json(body);
      }
      console.error(`[error-tracking] ${error?.name ?? "Error"}`); // ayrıntı/gövde yazılmaz
      return res.status(500).json({ status: "Error", code: "ERROR_TRACKING_FAILED" });
    }
  };

  const base = "/services/:id/error-tracking";
  const pre = [requireAuth, noStore, gate];

  r.get(base, ...pre, limiters.read, loadService, handle(async (req, res) => {
    res.json(await service.status(req.etService));
  }));

  r.post(base, ...pre, limiters.create, loadService, handle(async (req, res) => {
    const { created, view } = await service.enable(req.etService);
    res.status(created ? 201 : 200).json(view);
  }));

  // Müşteri, GlitchTip'in kendi arayüzüne hesabının e-postasıyla davet edilir (yalnız hizmet sahibi).
  r.post(`${base}/access`, ...pre, limiters.create, loadService, loadTracking, handle(async (req, res) => {
    res.json(await service.grantAccess(req.etRow, req.user.email));
  }));

  r.delete(base, ...pre, limiters.mutate, loadService, handle(async (req, res) => {
    await service.disable(req.etService.id);
    res.status(204).end();
  }));

  r.get(`${base}/issues`, ...pre, limiters.read, loadService, loadTracking, handle(async (req, res) => {
    const { status = "unresolved", cursor, limit } = req.query;
    if (typeof status !== "string" || !isIssueStatus(status)) return res.status(400).json({ status: "Invalid status", code: "INVALID_STATUS" });
    if (cursor !== undefined && (typeof cursor !== "string" || !CURSOR_RE.test(cursor))) return res.status(400).json({ status: "Invalid cursor", code: "INVALID_CURSOR" });
    let n = 25;
    if (limit !== undefined) {
      n = Number(limit);
      if (typeof limit !== "string" || !Number.isInteger(n) || n < 1) return res.status(400).json({ status: "Invalid limit", code: "INVALID_LIMIT" });
      n = Math.min(n, 50);
    }
    res.json(await service.listIssues(req.etRow, { status, cursor, limit: n }));
  }));

  r.get(`${base}/issues/:issueId`, ...pre, limiters.read, loadService, loadTracking, handle(async (req, res) => {
    res.json(await service.getIssue(req.etRow, req.params.issueId));
  }));

  r.put(`${base}/issues/:issueId`, ...pre, limiters.mutate, loadService, loadTracking, handle(async (req, res) => {
    res.json(await service.setIssueStatus(req.etRow, req.params.issueId, req.body?.status));
  }));

  return r;
}
