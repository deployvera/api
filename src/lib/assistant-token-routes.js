import { Router } from "express";
import { AssistantTokenError, parseCreateInput } from "./assistant-tokens.js";

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function failure(res, error, logger) {
  if (error instanceof AssistantTokenError) {
    return res.status(error.status).json({ status: "Assistant token request failed", code: error.code });
  }
  // Ham veritabanı/altyapı metni istemciye gitmez; yalnız sunucu günlüğüne.
  logger.error(`[assistant-tokens] ${error?.message ?? "bilinmeyen hata"}`);
  return res.status(500).json({ status: "Assistant token operation failed", code: "ASSISTANT_TOKEN_FAILED" });
}

/**
 * Jeton yönetimi: normal oturum + tek kullanımlık hesap yeniden doğrulaması
 * (X-Account-Reauth). Asistan jetonunun kendisi bu uçlara erişemez; buradaki
 * `requireAuth` yalnız oturum JWT'sini kabul eder.
 *
 * `requireAuth`, `requireAccountReauth` ve hız sınırlayıcılar index.js'ten
 * enjekte edilir; böylece bu modül Redis/veritabanı olmadan test edilebilir.
 */
export function makeAssistantTokenRouter({
  store, requireAuth, requireAccountReauth, readLimiter, writeLimiter, logger = console,
}) {
  const router = Router();

  router.post("/", requireAuth, writeLimiter, (req, res, next) => {
    // Gövde tek kullanımlık yeniden doğrulama tüketilmeden önce doğrulanır.
    try {
      req.assistantTokenInput = parseCreateInput(req.body);
    } catch (error) {
      return failure(res, error, logger);
    }
    return next();
  }, requireAccountReauth, async (req, res) => {
    try {
      // Etkinlik kaydına günlük yetkisi de yansır (activity.js bu alanı okur).
      if (req.assistantTokenInput.allowLogs) req.activityAction = "ASSISTANT_TOKEN_CREATE_WITH_LOGS";
      const { token, record } = await store.create(req.user.id, req.assistantTokenInput);
      res.status(201).json({
        status: "Assistant token created",
        // Düz metin yalnız bu yanıtta görünür; sonradan hiçbir uçtan okunamaz.
        token,
        assistantToken: record,
      });
    } catch (error) {
      failure(res, error, logger);
    }
  });

  // Liste sır içermez (yalnız önek ve üst veri): yeniden doğrulama gerekmez.
  router.get("/", requireAuth, readLimiter, async (req, res) => {
    try {
      res.json({ status: "ok", assistantTokens: await store.list(req.user.id) });
    } catch (error) {
      failure(res, error, logger);
    }
  });

  router.delete("/:id", requireAuth, writeLimiter, (req, res, next) => {
    if (!UUID_SHAPE.test(req.params.id)) {
      return res.status(404).json({ status: "Assistant token not found", code: "ASSISTANT_TOKEN_NOT_FOUND" });
    }
    return next();
  }, requireAccountReauth, async (req, res) => {
    try {
      if (!await store.revoke(req.user.id, req.params.id.toLowerCase())) {
        return res.status(404).json({ status: "Assistant token not found", code: "ASSISTANT_TOKEN_NOT_FOUND" });
      }
      return res.json({ status: "Assistant token revoked" });
    } catch (error) {
      return failure(res, error, logger);
    }
  });

  return router;
}
