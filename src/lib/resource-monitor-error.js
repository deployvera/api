/**
 * Not yalnız sabit neden kodlarından üretilir; ham hata metni (bağlantı dizesi, sağlayıcı yanıtı) e-postaya girmez.
 */
const REASON_SHAPE = /^[A-Z]+(_[A-Z0-9]+)*$/;

const HINTS = [
];

/**
 * @param {{ code?: string, reason?: string }} error
 * @returns {{ status: number, code: string, note: string }}
 */
export function resourceMonitorFailure(error) {
  if (error?.code === "RESOURCE_RANGE_INVALID") return { status: 400, code: "RESOURCE_RANGE_INVALID", note: "" };
  const known = typeof error?.reason === "string" && REASON_SHAPE.test(error.reason) && HINTS.find(([pattern]) => pattern.test(error.reason));
  const reason = known ? error.reason : "UNEXPECTED";
}
