import { Router } from "express";
import { AssistantTokenError } from "./assistant-tokens.js";
import { deriveUserRef } from "./veyra-config.js";
import { encodeEvent, makeSseParser, sanitizeEvent } from "./veyra-sse.js";

/**
 * Veyra "ask" proxy'si: POST /api/assistant/ask ve GET /api/assistant/status
 * (sözleşme: docs/veyra-ask.md). Oturumlu, admin olmayan kullanıcı soru sorar;
 * host-api o kullanıcıya özel kısa ömürlü salt okunur jeton üretip Veyra'nın
 * iç ucunu çağırır ve akışı süzerek istemciye aktarır.
 *
 * Bağımlılıklar (config, requireAuth, sınırlayıcılar, kilit, jeton sağlayıcısı,
 * fetch) index.js'ten enjekte edilir; bu modül Redis/veritabanı olmadan test edilir.
 *
 * Yanıt hataları `res.json` yerine doğrudan yazılır: index.js'teki genel `res.json`
 * sarmalayıcıları `error` alanını siler/loglar ve 5xx'te yöneticiye e-posta gönderir;
 * sözleşmenin `{ error }` gövdesi bozulmasın diye bu uçta kullanılmazlar.
 */

export const VEYRA_LIMITS = Object.freeze({ perMinute: 12, perDay: 300, statusPerMinute: 60 });
export const MAX_MESSAGE_LENGTH = 2000;
export const MAX_STREAM_BYTES = 2 * 1024 * 1024;
export const HEARTBEAT_INTERVAL_MS = 15_000;
export const STREAM_BUSY_RETRY_AFTER_SECONDS = 5;
export const LOCALES = Object.freeze(["tr", "en", "de", "fr", "zh"]);

const ALLOWED_FIELDS = new Set(["message", "conversationId", "locale", "focusProjectId"]);
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORBIDDEN_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Gövde doğrulaması: fazla alan reddedilir. Başarısızsa null; başarılıysa Veyra'ya
 * gidecek, sabit sırada ve yalnız bilinen alanlardan kurulmuş yeni nesne.
 */
export function parseAskInput(body) {
  if (!isPlainObject(body)) return null;
  if (Object.keys(body).some((key) => !ALLOWED_FIELDS.has(key))) return null;

  const { message, conversationId, locale, focusProjectId } = body;
  if (typeof message !== "string" || message.length < 1 || message.length > MAX_MESSAGE_LENGTH
    || !message.trim() || FORBIDDEN_CONTROL.test(message)) return null;
  if (conversationId !== undefined && !(typeof conversationId === "string" && UUID_SHAPE.test(conversationId))) return null;
  if (locale !== undefined && !LOCALES.includes(locale)) return null;
  // Proje kimlikleri dağıtım UUID'leridir; başka biçim Veyra'ya hiç gitmez.
  if (focusProjectId !== undefined && !(typeof focusProjectId === "string" && UUID_SHAPE.test(focusProjectId))) return null;

  return {
    message,
    ...(conversationId !== undefined ? { conversationId: conversationId.toLowerCase() } : {}),
    ...(locale !== undefined ? { locale } : {}),
    ...(focusProjectId !== undefined ? { focusProjectId: focusProjectId.toLowerCase() } : {}),
  };
}

/** Kullanıcı başına sınırlayıcılar; `rateLimit` (lib/rate-limit.js) fabrikası enjekte edilir. */
export function buildVeyraLimiters(rateLimit) {
  const keyFrom = (req) => req.user.id;
  return {
    minute: rateLimit({ name: "veyra-ask-minute", max: VEYRA_LIMITS.perMinute, windowSeconds: 60, keyFrom }),
    day: rateLimit({ name: "veyra-ask-day", max: VEYRA_LIMITS.perDay, windowSeconds: 86_400, keyFrom }),
    status: rateLimit({ name: "veyra-status", max: VEYRA_LIMITS.statusPerMinute, windowSeconds: 60, keyFrom }),
  };
}

function sendError(res, status, error, headers = {}) {
  if (res.headersSent) return;
  res.status(status).set(headers).type("application/json").send(JSON.stringify({ error }));
}

/** host-api'nin mevcut 429 gövdesiyle aynı (lib/rate-limit.js); panel farklı kökenden Retry-After başlığını okuyamaz. */
function sendRateLimited(res, seconds) {
  if (res.headersSent) return;
  res.status(429).set("Retry-After", String(seconds)).json({ status: "Too many requests", code: "RATE_LIMITED", retryAfterSeconds: seconds });
}

const errorLabel = (error) => String(error?.cause?.code ?? error?.code ?? error?.name ?? "error").slice(0, 60);

const ERROR_CODE_SHAPE = /^[a-z0-9_.-]{1,64}$/i;
const MAX_ERROR_BODY_CHARS = 4096;
const DEFAULT_RETRY_AFTER_SECONDS = 30;
const MAX_RETRY_AFTER_SECONDS = 3600;

/**
 * Veyra iç ucu hata gövdesi: `{ success:false, error:{ code } }`. Yalnız `code` okunur (biçim doğrulanır);
 * gövdenin kalanı atılır. Okunamazsa null. Gövde tüketilir.
 */
async function upstreamErrorCode(upstream) {
  try {
    const raw = (await upstream.text()).slice(0, MAX_ERROR_BODY_CHARS);
    const code = JSON.parse(raw)?.error?.code;
    return typeof code === "string" && ERROR_CODE_SHAPE.test(code) ? code : null;
  } catch {
    return null;
  }
}

/** Veyra hata durumunu istemci yanıtına çevirir; Veyra'nın kendi metni/kodu istemciye gitmez. */
function mapUpstreamFailure(status, retryAfter) {
  if (status === 409) return { status: 409, error: "conversation_busy" };
  if (status === 429) {
    const seconds = Number.parseInt(String(retryAfter ?? ""), 10);
    const value = Number.isInteger(seconds) && seconds >= 1 ? Math.min(seconds, MAX_RETRY_AFTER_SECONDS) : DEFAULT_RETRY_AFTER_SECONDS;
    return { status: 429, retryAfterSeconds: value };
  }
  // 401 (servis anahtarı: bizim yapılandırma hatamız), 403, 502 platform_unavailable ve diğerleri
  return { status: 502, error: "veyra_unavailable" };
}

export function makeVeyraAskRouter({
  config, requireAuth, limiters, streamGate, tokens, fetchImpl = fetch, logger = console, now = Date.now,
  heartbeatMs = HEARTBEAT_INTERVAL_MS,
}) {
  const router = Router();

  // Panel oturumu gerekir: erişim anahtarı (PAT/OAuth) ile Veyra'ya erişilmez.
  const sessionOnly = (req, res, next) => (req.pat ? sendError(res, 403, "forbidden") : next());
  // Yönetici hesapları Veyra'yı kullanamaz.
  const customerOnly = (req, res, next) => (req.user?.role === "admin" ? sendError(res, 403, "forbidden") : next());

  router.get("/status", requireAuth, sessionOnly, (req, res, next) => {
    if (!config.customers) return res.json({ enabled: false });   // "admin" kipinde müşteriye kapalı
    return next();
  }, customerOnly, limiters.status, (_req, res) => res.json({ enabled: true }));

  router.post("/ask",
    // Kapalıyken başka hiçbir iş yapılmaz: kimlik doğrulama, jeton, ağ çağrısı yok.
    (_req, res, next) => (config.customers ? next() : sendError(res, 503, "veyra_disabled")),
    requireAuth, sessionOnly, customerOnly, limiters.minute, limiters.day,
    (req, res, next) => {
      const input = parseAskInput(req.body);
      if (!input) return sendError(res, 400, "invalid_request");
      req.veyraInput = input;
      return next();
    },
    async (req, res) => {
      try {
        await handleAsk(req, res);
      } catch (error) {
        logger.error(`[veyra] beklenmeyen hata: ${errorLabel(error)}`);
        sendError(res, 502, "veyra_unavailable");
        if (!res.writableEnded) res.end();
      }
    });

  async function handleAsk(req, res) {
    const startedAt = now();
    const userId = req.user.id;
    const userRef = deriveUserRef(config.userRefSecret, userId);
    const logRef = userRef.slice(0, 16);
    const log = (status, outcome, upstreamStatus) => logger.log(
      `[veyra] ask ref=${logRef} status=${status} outcome=${outcome}${upstreamStatus ? ` upstream=${upstreamStatus}` : ""} ms=${now() - startedAt}`,
    );

    const slot = await streamGate.acquire(userId);
    if (!slot) {
      log(429, "stream_in_progress");
      return sendRateLimited(res, STREAM_BUSY_RETRY_AFTER_SECONDS);
    }

    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(config.timeoutMs)]);
    let clientGone = false;
    res.once("close", () => {
      if (res.writableFinished) return;
      clientGone = true;
      controller.abort(); // istemci koptu: upstream isteği iptal
    });

    try {
      let token;
      try {
        token = await tokens.get(userId);
      } catch (error) {
        const forbidden = error instanceof AssistantTokenError && error.status === 403;
        logger.error(`[veyra] dahili jeton üretilemedi: ${errorLabel(error)}`);
        log(forbidden ? 403 : 502, "token_failed");
        return sendError(res, forbidden ? 403 : 502, forbidden ? "forbidden" : "veyra_unavailable");
      }

      const call = async (assistantToken) => {
        try {
          return { response: await fetchImpl(config.askUrl, {
            method: "POST",
            redirect: "error",
            signal,
            headers: {
              "content-type": "application/json",
              accept: "text/event-stream",
              authorization: `Bearer ${config.serviceKey}`,
              "x-veyra-assistant-token": assistantToken,
              "x-veyra-user-ref": userRef,
            },
            body: JSON.stringify(req.veyraInput),
          }) };
        } catch (error) {
          return { error };
        }
      };

      let attempt = await call(token);
      if (attempt.error) {
        logger.error(`[veyra] Veyra'ya ulaşılamadı: ${errorLabel(attempt.error)}`);
        log(clientGone ? 499 : 502, clientGone ? "client_closed" : "unreachable");
        return sendError(res, 502, "veyra_unavailable");
      }
      let upstream = attempt.response;

      // Veyra kullanıcı jetonunu reddetti: dahili jetonu yenileyip BİR kez yeniden dene.
      if (upstream.status === 403 && (await upstreamErrorCode(upstream)) === "token_rejected") {
        tokens.forget(userId);
        try {
          token = await tokens.get(userId);
        } catch (error) {
          logger.error(`[veyra] dahili jeton yenilenemedi: ${errorLabel(error)}`);
          log(502, "token_failed");
          return sendError(res, 502, "veyra_unavailable");
        }
        attempt = await call(token);
        if (attempt.error) {
          logger.error(`[veyra] Veyra'ya ulaşılamadı: ${errorLabel(attempt.error)}`);
          log(clientGone ? 499 : 502, clientGone ? "client_closed" : "unreachable");
          return sendError(res, 502, "veyra_unavailable");
        }
        upstream = attempt.response;
      }

      const contentType = upstream.headers.get("content-type") ?? "";
      if (!upstream.ok || !upstream.body || !/^text\/event-stream/i.test(contentType)) {
        const code = upstream.ok ? null : await upstreamErrorCode(upstream);
        await upstream.body?.cancel().catch(() => {});
        logger.error(`[veyra] Veyra beklenmeyen yanıt verdi: status=${upstream.status}${code ? ` code=${code}` : ""}`);
        const mapped = mapUpstreamFailure(upstream.status, upstream.headers.get("retry-after"));
        log(mapped.status, "upstream_rejected", upstream.status);
        return mapped.status === 429 ? sendRateLimited(res, mapped.retryAfterSeconds) : sendError(res, mapped.status, mapped.error);
      }

      const outcome = await pipeStream({ req, res, upstream, signal, controller, isClientGone: () => clientGone });
      log(200, outcome, upstream.status);
      return undefined;
    } finally {
      controller.abort();
      await slot.release().catch((error) => logger.warn(`[veyra] akış kilidi bırakılamadı: ${errorLabel(error)}`));
    }
  }

  async function pipeStream({ req, res, upstream, signal, controller, isClientGone }) {
    // writeHead: Express'in `set` karakter kümesi eklemesi olmadan sözleşmedeki başlıklar aynen yazılır.
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    req.socket?.setNoDelay?.(true);

    const canWrite = () => !isClientGone() && !res.writableEnded && !res.destroyed;
    const write = async (chunk) => {
      if (!canWrite()) return;
      if (res.write(chunk)) return;
      await new Promise((resolve) => {
        const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
        res.once("drain", done);
        res.once("close", done);
      });
    };

    // Bazı vekiller boşta kalan akışı keser; yorum satırı olay sayılmaz.
    const heartbeat = setInterval(() => void write(": ping\n\n").catch(() => {}), heartbeatMs);
    heartbeat.unref?.();

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    const queue = [];
    const parser = makeSseParser((raw) => {
      const event = sanitizeEvent(raw);
      if (event) queue.push(event);
    });
    let sawDone = false;
    let sawError = false;
    let received = 0;
    let outcome = "ok";

    try {
      while (!sawDone) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > MAX_STREAM_BYTES) throw Object.assign(new Error("STREAM_TOO_LARGE"), { code: "STREAM_TOO_LARGE" });
        parser.push(decoder.decode(value, { stream: true }));
        for (const event of queue.splice(0)) {
          if (sawDone) break;
          await write(encodeEvent(event));
          if (event.type === "error") sawError = true;
          if (event.type === "done") sawDone = true;
        }
      }
      if (!sawDone) {
        outcome = "truncated";
        if (!sawError) await write(encodeEvent({ type: "error", code: "veyra_unavailable" }));
        await write(encodeEvent({ type: "done", stopReason: "error" }));
      }
    } catch (error) {
      outcome = isClientGone() ? "client_closed" : signal.aborted ? "timeout" : "upstream_error";
      if (outcome === "upstream_error") logger.error(`[veyra] akış okunamadı: ${errorLabel(error)}`);
      const code = error?.code === "STREAM_TOO_LARGE" || error?.name === "SseOverflowError" ? "internal" : "veyra_unavailable";
      await write(encodeEvent({ type: "error", code }));
      await write(encodeEvent({ type: "done", stopReason: "error" }));
    } finally {
      clearInterval(heartbeat);
      controller.abort(); // olası upstream bağlantısını kapat
      await reader.cancel().catch(() => {});
      if (!res.writableEnded) res.end();
    }
    return outcome;
  }

  return router;
}
