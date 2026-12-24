// Yedek uzlaştırıcı: her müşteri veritabanında günlük yedek zamanlaması VAR ve politikaya uygun olsun (müşteri
// yedeksiz kalamaz); başarısız/gecikmiş yedekleri ve dış kopya sorunlarını yöneticiye bildirir.
// Hem API içindeki periyodik tur (apply=true) hem ops betiği (varsayılan kuru çalışma) aynı kodu kullanır.
import { backupConfig, classifyExecutions, backupHealth, backupSupported } from "./database-backup-policy.js";
import { ensureDatabaseBackup } from "./database-backups.js";

const asList = (value) => (Array.isArray(value) ? value : Array.isArray(value?.data) ? value.data : []);
const short = (error) => String(error?.message ?? error ?? "unknown").replace(/[\r\n]+/g, " ").slice(0, 120);

export const BACKUP_ALERT_CODES = [
  "DATABASE_BACKUP_SETUP_FAILED", "DATABASE_BACKUP_FAILING", "DATABASE_BACKUP_STALE",
  "DATABASE_BACKUP_OFFSITE_FAILED", "DATABASE_BACKUP_OFFSITE_NOT_CONFIGURED",
];

/**
 * @param {object} args
 * @param {object} args.deps { listTargets, listBackups, createBackup, updateBackup, listExecutions, saveOffsiteSince?, saveHealth?, alert?, logger? }
 * @param {boolean} [args.apply]  false (varsayılan) = kuru çalışma: hiçbir şey yazılmaz, uyarı gönderilmez.
 * @param {boolean} [args.withHealth] kuru çalışmada da yürütmeleri okuyup sağlık durumunu raporlar.
 */
export async function reconcileDatabaseBackups({
  deps, apply = false, withHealth = false, backupNow = true, pauseMs = 0, config = deps.config ?? backupConfig(), now = Date.now,
} = {}) {
  const logger = deps.logger ?? console;
  const summary = { apply, checked: 0, created: 0, updated: 0, ok: 0, failed: 0, problems: [], results: [] };
  if (!config.automation) return { ...summary, skipped: "DB_BACKUP_AUTOMATION=false" };
  const rows = (await deps.listTargets()).filter((row) => row?.coolify_uuid && backupSupported(row));
  const backupDeps = { ...deps, config };

  const raise = async (code, row, note) => {
    summary.problems.push({ code, id: row?.id ?? null, note });
    if (apply && deps.alert) await deps.alert({ code, row, note }).catch((error) => logger.warn?.(`[db-backup] uyarı gönderilemedi (${code}): ${short(error)}`));
  };

  for (const row of rows) {
    summary.checked += 1;
    const entry = { id: row.id, name: row.name, engine: row.engine, status: row.status };
    let ensured;
    try {
      ensured = await ensureDatabaseBackup(row, backupDeps, { dryRun: !apply, backupNow: backupNow && apply && String(row.status) === "RUNNING" });
      // Aynı anda onlarca ilk dökümün diski yüklememesi için ilk yedekler arasında bekle.
      if (apply && ensured.action === "created" && pauseMs > 0) await (deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(pauseMs);
      entry.action = ensured.action;
      if (ensured.fields) entry.fields = ensured.fields;
      if (ensured.action === "created") summary.created += 1;
      else if (ensured.action === "updated") summary.updated += 1;
      else summary.ok += 1;
    } catch (error) {
      summary.failed += 1;
      entry.action = "failed";
      entry.error = short(error);
      summary.results.push(entry);
      await raise("DATABASE_BACKUP_SETUP_FAILED", row, `Yedek zamanlaması uygulanamadı: ${short(error)}`);
      continue;
    }

    if (apply && deps.saveOffsiteSince) {
      const since = ensured.offsiteActive ? (row.backup_offsite_since ?? new Date(now()).toISOString()) : null;
      if ((since === null) !== (row.backup_offsite_since === null || row.backup_offsite_since === undefined)) {
        await deps.saveOffsiteSince(row, since).catch((error) => logger.warn?.(`[db-backup] dış kopya zamanı kaydedilemedi: ${short(error)}`));
      }
    }

    // Sağlık: yalnız çalışan ve zamanlaması önceden var olan veritabanları (yeni oluşturulan henüz yedek almamıştır).
    if ((apply || withHealth) && String(row.status) === "RUNNING" && ensured.action !== "created") {
      try {
        const schedules = asList(await deps.listBackups(row.coolify_uuid));
        const primary = schedules[0];
        const result = primary ? await deps.listExecutions(row.coolify_uuid, primary.uuid) : [];
        const list = asList(result?.executions ?? result).slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        const items = classifyExecutions(list, { config, offsiteSince: row.backup_offsite_since ?? null });
        const health = backupHealth(items, { scheduleExists: Boolean(primary), now: now(), config, databaseCreatedAt: row.created_at });
        entry.health = health.state;
        entry.lastSuccessAt = health.lastSuccessAt;
        if (apply && deps.saveHealth) {
          await deps.saveHealth(row, { state: health.state, lastSuccessAt: health.lastSuccessAt ?? null, sizeBytes: health.lastSuccessSizeBytes ?? null })
            .catch((error) => logger.warn?.(`[db-backup] durum kaydedilemedi: ${short(error)}`));
        }
        if (health.state === "failing") await raise("DATABASE_BACKUP_FAILING", row, `Son yedek başarısız: ${health.lastFailureAt ?? "-"}; son başarılı: ${health.lastSuccessAt ?? "yok"}`);
        else if (health.state === "stale") await raise("DATABASE_BACKUP_STALE", row, `Yedek gecikmiş; son başarılı: ${health.lastSuccessAt ?? "yok"}`);
        const recent = items.find((item) => item.status === "success");
        if (recent?.offsiteFailed) await raise("DATABASE_BACKUP_OFFSITE_FAILED", row, `Dış depoya yükleme başarısız (yürütme ${recent.id.slice(0, 8)})`);
      } catch (error) {
        entry.health = "unknown";
        logger.warn?.(`[db-backup] sağlık okunamadı (${String(row.id).slice(0, 8)}): ${short(error)}`);
      }
    }
    summary.results.push(entry);
  }

  // shortcut: host-rclone modunda son gece çalışmasının yaşı denetlenmiyor (API konteyneri systemd'yi okuyamaz); host zamanlayıcısı kendi arızasını bildirir.
  if (!config.s3StorageUuid && !config.hostOffsite && rows.length > 0) {
    await raise("DATABASE_BACKUP_OFFSITE_NOT_CONFIGURED", rows[0], "BACKUP_S3_STORAGE_UUID tanımlı değil: yalnız sunucudaki son yedekler tutuluyor, 30 günlük dış kopya yok");
  }
  return summary;
}
