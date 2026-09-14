const enabled = (value) => value === true || value === 1 || value === "1" || value === "true";

/** API calls can originate from either a person or automation. Never guess. */
export function buildTrigger(raw, recordedSource) {
  if (["PUSH", "MANUAL"].includes(recordedSource)) return recordedSource;
  if (enabled(raw.is_webhook)) return "PUSH";
  if (enabled(raw.is_api)) return "API";
  return "MANUAL";
}
