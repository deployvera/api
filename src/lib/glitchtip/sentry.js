/*
 * GlitchTip (Sentry SDK uyumlu) başlatma ve yardımcıları. DSN koda gömülmez: GLITCHTIP_DSN yoksa SDK hiç
 * başlatılmaz (ağ yok, süreç davranışı değişmez). Gizlilik: sendDefaultPii=false + scrub.js kancaları.
 */
import * as Sentry from "@sentry/node";
import { scrubEvent, scrubBreadcrumb } from "./scrub.js";

export const TRACES_SAMPLE_RATE = 0.05;

/** Release: açık ayar, yoksa Coolify'ın verdiği commit sha'sı. */
export function resolveRelease(env = process.env) {
  const sha = env.GLITCHTIP_RELEASE || env.SOURCE_COMMIT || env.COOLIFY_GIT_COMMIT_SHA || env.COOLIFY_COMMIT_SHA || env.GIT_COMMIT || "";
  const value = String(sha).trim();
  return value ? (/^[0-9a-f]{40}$/i.test(value) ? value.slice(0, 12) : value.slice(0, 64)) : undefined;
}

/** Saf yapılandırma üretici (test edilebilir). DSN yoksa null. */
export function buildSentryOptions(env = process.env) {
  const dsn = String(env.GLITCHTIP_DSN || "").trim();
  if (!dsn) return null;
  return {
    dsn,
    environment: String(env.GLITCHTIP_ENVIRONMENT || "production"),
    release: resolveRelease(env),
    sendDefaultPii: false,
    tracesSampleRate: TRACES_SAMPLE_RATE,
    // profiling ve replay bilerek yok: profilesSampleRate / profiler / replay entegrasyonu tanımlanmaz.
    includeLocalVariables: false,
    maxBreadcrumbs: 30,
    ignoreTransactions: [/\/api\/health\/?$/],
    beforeSend: (event) => scrubEvent(event),
    beforeSendTransaction: (event) => scrubEvent(event),
    beforeBreadcrumb: (breadcrumb) => scrubBreadcrumb(breadcrumb),
    // Konsol günlükleri iz olarak toplanmaz (e-posta/sır içerebilir); yakalanmamış reddetme eskisi gibi süreci düşürür.
    integrations: (defaults) => [
      ...defaults.filter((item) => item.name !== "Console" && item.name !== "OnUnhandledRejection"),
      Sentry.onUnhandledRejectionIntegration({ mode: "strict" }),
    ],
  };
}

let started = false;

/** Yalnız GLITCHTIP_DSN varsa başlatır; tekrar çağrı zararsız. */
export function initGlitchtip(env = process.env) {
  if (started) return true;
  const options = buildSentryOptions(env);
  if (!options) return false;
  try {
    Sentry.init(options);
    started = true;
  } catch (error) {
    console.warn(`[glitchtip] başlatılamadı, kapalı devam: ${error?.message}`);
  }
  return started;
}

export const glitchtipEnabled = () => started && Sentry.isEnabled();

/** Express hata yakalayıcısını bağlar; hiçbir rota/ara katmandan SONRA, diğer hata ara katmanlarından ÖNCE çağrılmalı. */
export function attachExpressErrorHandler(app) {
  if (!glitchtipEnabled()) return false;
  Sentry.setupExpressErrorHandler(app);
  return true;
}

export const captureEvent = (event) => {
  if (glitchtipEnabled()) Sentry.captureEvent(event);
};

/** Kapanışta bekleyen olayları gönderir; sınırlı süre, asla fırlatmaz. */
export async function flushGlitchtip(timeoutMs = 2000) {
  if (!glitchtipEnabled()) return true;
  try { return await Sentry.flush(timeoutMs); } catch { return false; }
}
