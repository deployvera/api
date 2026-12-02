import { internalBrandName } from "./internal-mode.js";

const ENDPOINT = "https://api.netgsm.com.tr/sms/rest/v2/otp";

export const netgsmConfigured = (env = process.env) =>
  env.INTERNAL_MODE === "true" &&
  Boolean(env.NETGSM_USERCODE && env.NETGSM_PASSWORD && env.NETGSM_MSGHEADER);

export function netgsmNumber(value) {
  let digits = String(value ?? "").replace(/\D/g, "");
  if (digits.startsWith("90") && digits.length === 12) digits = digits.slice(2);
  if (digits.startsWith("0") && digits.length === 11) digits = digits.slice(1);
  if (!/^5\d{9}$/.test(digits)) throw new Error("NETGSM_PHONE_INVALID");
  return digits;
}

export async function sendNetgsmOtp({ to, otp, fetchImpl = fetch, env = process.env }) {
  if (!netgsmConfigured(env)) return { delivered: false, reason: "not_configured" };

  const response = await fetchImpl(ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${env.NETGSM_USERCODE}:${env.NETGSM_PASSWORD}`).toString("base64")}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      msgheader: env.NETGSM_MSGHEADER,
      msg: `${internalBrandName(env)} dogrulama kodunuz: ${otp}`,
      no: netgsmNumber(to),
      appname: internalBrandName(env),
    }),
    signal: AbortSignal.timeout(10_000),
  });

  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.code !== "00") {
    throw new Error(`NETGSM_OTP_FAILED:${result.code ?? response.status}`);
  }
  return { delivered: true, jobId: result.jobid };
}
