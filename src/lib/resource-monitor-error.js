/**
 * Kaynak izleme hatasını HTTP yanıtına ve yönetici e-postasındaki kısa nota çevirir.
 * Not yalnız sabit neden kodlarından üretilir; ham hata metni (bağlantı dizesi, sağlayıcı yanıtı) e-postaya girmez.
 */
const REASON_SHAPE = /^[A-Z]+(_[A-Z0-9]+)*$/;

const HINTS = [
  [/^NO_RECENT_DATA$/, "Son 6 saatte Sentinel örneği yazılmadı (deployvera-server-load-sampler zamanlayıcısı ya da coolify-sentinel kapsayıcısı durmuş olabilir; bkz. docs/ops/SENTINEL_METRICS.md)."],
  [/^DB_ERROR$/, "sentinel_metric_samples okunamadı (db/207 uygulanmamış ya da yetki eksik olabilir); ayrıntı API günlüğünde ([sentinel-metrics] satırı)."],
];
const UNEXPECTED_HINT = "Beklenmeyen hata; ayrıntı API günlüğünde ([sentinel-metrics] ya da [resources] satırı).";

/**
 * @param {{ code?: string, reason?: string }} error
 * @returns {{ status: number, code: string, note: string }}
 */
export function resourceMonitorFailure(error) {
  if (error?.code === "RESOURCE_RANGE_INVALID") return { status: 400, code: "RESOURCE_RANGE_INVALID", note: "" };
  const known = typeof error?.reason === "string" && REASON_SHAPE.test(error.reason) && HINTS.find(([pattern]) => pattern.test(error.reason));
  const reason = known ? error.reason : "UNEXPECTED";
  return { status: 503, code: "RESOURCE_MONITOR_UNAVAILABLE", note: `Neden: ${reason}. ${known ? known[1] : UNEXPECTED_HINT}` };
}
