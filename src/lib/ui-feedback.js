// Harman -> eski görünüm geçişinde toplanan isteğe bağlı geri bildirim. Nedenler sabit liste; panel aynı anahtarları gönderir.
export const UI_FEEDBACK_KINDS = ["harman_to_classic"];
export const UI_FEEDBACK_REASONS = ["not_found", "missing_feature", "slow", "habit", "design", "other"];
export const UI_FEEDBACK_NOTE_MAX = 500;

/** Geçerliyse {kind, reasons, note}, değilse null. Yinelenen nedenler tekilleşir; bilinmeyen neden tüm gövdeyi reddeder. */
export function parseUiFeedback(body) {
  const { kind, reasons, note } = body || {};
  if (!UI_FEEDBACK_KINDS.includes(kind)) return null;
  if (!Array.isArray(reasons) || reasons.length > UI_FEEDBACK_REASONS.length) return null;
  if (!reasons.every((reason) => UI_FEEDBACK_REASONS.includes(reason))) return null;
  if (note !== undefined && typeof note !== "string") return null;
  const cleanNote = String(note ?? "").trim();
  if (cleanNote.length > UI_FEEDBACK_NOTE_MAX) return null;
  return { kind, reasons: [...new Set(reasons)], note: cleanNote };
}
