import sql from "../config/db.js";
import { clientIp } from "./rate-limit.js";
import {
  activityAction, activityRoute, activityTarget, requestPath,
} from "./activity-classification.js";
import { captureLifecycleFromRequest } from "./log-archive-capture.js";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export async function recordUserActivity(req, statusCode) {
  const path = requestPath(req);
  const target = activityTarget(req, path);
  await sql`
    SELECT record_user_activity(
      ${req.user.id}, ${req.user.email}, ${req.user.role || "user"},
      ${req.activityAction ?? activityAction(path)}, ${target.type}, ${target.id},
      ${statusCode < 400}, ${statusCode}, ${req.method}, ${activityRoute(req, path)},
      ${clientIp(req)}, ${req.headers["user-agent"] || null}
    )
  `;
}

/**
 * Auth middlewareleri rota içinde çalıştığı için req.user yanıt tamamlanana
 * kadar oluşur. Dinleyici başta kaydolur, finish anında yalnız doğrulanmış
 * kullanıcıların yazma işlemlerini kaydeder. Kayıt hatası kullanıcı işlemini
 * geri almaz; sunucu alarmına dönüşür.
 */
export function userActivityMiddleware(req, res, next) {
  res.once("finish", () => {
    const path = requestPath(req);
    // The UI polls this POST endpoint; a successful refresh is not a user
    // mutation. Keep failures and actual deployment/settings actions audited.
    if (req.method === "POST" && /^\/deployments\/[^/]+\/sync$/i.test(path) && res.statusCode < 400) return;
    // Veyra sohbeti salt okunurdur; her mesaj kullanıcı etkinlik akışına/denetim arşivine "değişiklik" olarak yazılmaz.
    if (req.method === "POST" && /^\/assistant\/ask$/i.test(path)) return;
    // Ölçüm (journey/visit/behavior) ve salt okunur sorgu POST'ları kullanıcı değişikliği değildir; her sayfa/adım "USER_MUTATION" olarak akışı doldurmasın. Başarısızlıklar yine kaydedilir.
    if (req.method === "POST" && res.statusCode < 400 && /^\/(measurement\/(journey(\/authenticated)?|visit|behavior)|dns\/check|domains\/connections\/[^/]+\/check|deployments\/(inspect-repository|repository-branches))$/i.test(path)) return;
    if (/^\/deployments\/[^/]+\/workspace$/i.test(path) && ["terminalRead","terminalWrite","terminalResize","list"].includes(req.body?.action) && res.statusCode < 400) return;
    const deniedAdminAccess = path.startsWith("/admin/") && req.user && !req.admin;
    if (!req.user || (!MUTATING_METHODS.has(req.method) && !deniedAdminAccess) || (path.startsWith("/admin/") && req.admin)) return;
    void recordUserActivity(req, res.statusCode).catch((error) => {
      console.error(`[activity] ${req.method} ${path} kaydedilemedi:`, error.message);
    });
    // Hukuki arşiv (1 yıl, zincirli): yaşam döngüsü işlemlerinin kopyası. Hata isteği bozmaz.
    void captureLifecycleFromRequest(req, res.statusCode, path, clientIp(req));
  });
  next();
}
