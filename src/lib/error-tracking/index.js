import { errorTrackingConfig } from "./config.js";
import { createGlitchTipClient } from "./client.js";
import { createErrorTrackingStore } from "./store.js";
import { createErrorTrackingService } from "./service.js";
import { reconcileErrorTracking } from "./reconcile.js";

export { errorTrackingConfig } from "./config.js";
export { createErrorTrackingRouter } from "./routes.js";
export { createAlertHandler, createAlertLimiter, ALERT_JSON_OPTIONS, alertParseErrorHandler } from "./alerts.js";
export { notifyNewIssues, ALERT_POLL_INTERVAL_MS } from "./poll-alerts.js";
export { evaluateEligibility } from "./eligibility.js";
export { createErrorTrackingStore } from "./store.js";

/** Çalışma zamanı bağlantısı: ayar eksikse {config:{enabled:false}} döner ve hiçbir ağ/DB çağrısı yapılmaz. */
export function createErrorTrackingRuntime({ sql, env = process.env, fetchImpl, logger = console }) {
  const config = errorTrackingConfig(env);
  const store = createErrorTrackingStore(sql);
  if (!config.enabled) return { config, store, service: null, client: null, reconcile: async () => null };
  const client = createGlitchTipClient({ adminUrl: config.adminUrl, botToken: config.botToken, ...(fetchImpl ? { fetchImpl } : {}) });
  const service = createErrorTrackingService({ client, store, config, logger });
  return { config, store, client, service, reconcile: () => reconcileErrorTracking({ client, store, logger }) };
}
