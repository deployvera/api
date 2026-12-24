import { createAuthEventReporter } from "./auth-events.js";
import { captureEvent } from "./sentry.js";

/** Sürecin tek kimlik-olayı bildiricisi: sel koruması sayaçları süreç içinde paylaşılır. */
export const authEvents = createAuthEventReporter({ capture: captureEvent, log: (message) => console.warn(message) });

/** req yerine düz alanlar alır; ham parola/jeton/kod bu çağrıya verilmemelidir (yalnız hesap tanımlayıcısı). */
export const reportAuthFailure = (input) => authEvents.report(input);

/**
 * İstek nesnesinden kaba IP/user-agent türetip bildirir. clientIp tembel yüklenir (rate-limit.js Redis'e bağlanır;
 * DB/Redis'siz birim testlerini ve session.js'i bağımlılıktan korur). Beklenmez, hata fırlatmaz.
 */
export function reportAuthFailureForRequest(req, input) {
  if (!process.env.GLITCHTIP_DSN) return;
  void import("../rate-limit.js")
    .then(({ clientIp }) => reportAuthFailure({ ...input, ip: clientIp(req), userAgent: req?.headers?.["user-agent"] }))
    .catch(() => {});
}
