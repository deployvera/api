import { logArchiveConfig, purgeExpired } from "./log-archive.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 5 * 60 * 1000;

/**
 * Günlük saklama işi: yalnız süresi (expires_at, ekleme anında +365 gün) dolmuş
 */
export async function runLogArchivePurge({ config = logArchiveConfig(), purge = purgeExpired } = {}) {
  if (!config.purgeEnabled) return { skipped: true, deleted: 0 };
  const deleted = await purge();
  if (deleted > 0) console.log(`[log-archive] süresi dolan ${deleted} arşiv kaydı silindi`);
  return { skipped: false, deleted };
}

export function scheduleLogArchivePurge({ config = logArchiveConfig() } = {}) {
  if (!config.purgeEnabled) {
    return;
  }
  const run = () => runLogArchivePurge({ config }).catch((error) =>
    console.warn(`[log-archive] saklama temizliği başarısız: ${error.message}`));
  setTimeout(run, FIRST_RUN_DELAY_MS).unref();
  setInterval(run, DAY_MS).unref();
}
