// Yönetici raporlarının sorgu girdilerini ve önbellek anahtarlarını tek yerde normalleştirir.
// Anahtar ham istekten değil normalleştirilmiş değerden kurulur; geçersiz girdi yeni önbellek kaydı açamaz.
const REPORT_DAYS = Object.freeze([7, 14, 30, 90]);
const DEFAULT_REPORT_DAYS = 30;
const BEHAVIOR_REPORT_DEVICES = Object.freeze(["mobile", "tablet", "desktop"]);
const BEHAVIOR_PATH_MAX_LENGTH = 200;

export const reportDays = (value) => (REPORT_DAYS.includes(Number(value)) ? Number(value) : DEFAULT_REPORT_DAYS);

/** @returns {{ days: number, path: string|null, device: string|null }} */
export function behaviorReportQuery({ days, path, device } = {}) {
  return {
    days: reportDays(days),
    path: typeof path === "string" && path.startsWith("/") && path.length <= BEHAVIOR_PATH_MAX_LENGTH ? path : null,
    device: BEHAVIOR_REPORT_DEVICES.includes(device) ? device : null,
  };
}

export const journeyReportKey = (days) => `journey:${reportDays(days)}`;

export function behaviorReportKey(query) {
  const { days, path, device } = behaviorReportQuery(query);
  return `behavior:${days}:${device ?? "all"}:${path ?? ""}`;
}
