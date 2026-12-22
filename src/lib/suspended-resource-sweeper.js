/**
 * Askıdaki/engellenmiş hesapların hiçbir kaynağı çalışmasın: uygulama (Dockerfile/Nixpacks), Compose servisi ve
 * yönetilen veritabanı. Kayıtlı duruma (STOPPED/FAILED) güvenmez; Coolify'daki gerçek durumu okur, çalışanı durdurur
 * ve kaydı STOPPED yapar. Hesap askıya alınınca hemen (userId ile) ve periyodik olarak (tüm askıdakiler) çalışır.
 * Kaynak listesi: db/188 suspended_account_resources (yönetici hesapları hariç). Ödeme/fiyat mantığına dokunmaz.
 */

const RUNNING = /^(?:running|restarting|starting|degraded|healthy|unhealthy)/i;

export function isRunningStatus(status) {
  const value = String(status ?? "").trim();
  if (!value) return false;
  // Compose servisleri "running:healthy", "exited", "degraded:unhealthy" gibi bileşik durum döndürür.
  return RUNNING.test(value) && !/^exited/i.test(value);
}

async function defaultDeps() {
  const [{ default: sql }, { withUser }, coolify, runtime] = await Promise.all([
    import("../config/db.js"), import("./db-context.js"), import("./coolify.js"), import("./runtime.js"),
  ]);
  return {
    list: (userId) => sql`SELECT * FROM suspended_account_resources(${userId ?? null}::uuid)`,
    getResource: coolify.getResource,
    stopResource: coolify.stopResource,
    stopEngine: runtime.stopWorkloadByCoolifyUuid,
    // Motordaki veritabanının Coolify kimliği yoktur, yukarıdaki listede çıkmaz (db/265).
    listEngineDatabases: (userId) => sql`SELECT * FROM suspended_engine_databases(${userId ?? null}::uuid)`,
    stopEngineDatabase: runtime.stopWorkload,
    markStopped: async (row) => {
      if (row.resource_kind === "DATABASE") {
        await withUser(row.owner_id, (tx) => tx`UPDATE managed_databases SET status = 'STOPPED', updated_at = NOW() WHERE id = ${row.resource_id} AND status <> 'STOPPED'`);
      } else {
        await withUser(row.owner_id, (tx) => tx`UPDATE deployments SET status = 'STOPPED', auto_deploy = FALSE, updated_at = NOW() WHERE id = ${row.resource_id} AND status NOT IN ('STOPPED', 'FAILED')`);
      }
    },
    logger: console,
  };
}

/**
 * Dönüş: { checked, running, stopped, failed: [{ kind, id, reason }], unavailable }.
 * Bir kaynağın hatası diğerlerini durdurmaz.
 */
export async function sweepSuspendedAccountResources({ userId = null } = {}, injected = null) {
  const deps = injected ?? (await defaultDeps());
  const logger = deps.logger ?? console;
  const rows = await deps.list(userId);
  const result = { checked: 0, running: 0, stopped: 0, failed: [], unavailable: 0 };
  const sweepEngine = async (row, stop) => {
    try {
      if (await stop()) {
        result.running += 1;
        result.stopped += 1;
        await deps.markStopped(row).catch((error) => logger.warn(`[suspension-sweep] kayıt güncellenemedi (${String(row.resource_id).slice(0, 8)}): ${error?.message ?? error}`));
        logger.warn(`[suspension-sweep] askıdaki hesabın motor iş yükü durduruldu: account=${String(row.account_id).slice(0, 8)} id=${String(row.resource_id).slice(0, 8)}`);
      }
    } catch (error) {
      result.failed.push({ kind: row.resource_kind, id: row.resource_id, reason: String(error?.message ?? error).slice(0, 80) });
      logger.error(`[suspension-sweep] OPS UYARISI askıdaki hesabın motor iş yükü durdurulamadı: account=${String(row.account_id).slice(0, 8)} id=${String(row.resource_id).slice(0, 8)}`);
    }
  };
  for (const row of (await deps.listEngineDatabases?.(userId)) ?? []) {
    result.checked += 1;
    await sweepEngine(row, () => deps.stopEngineDatabase(row));
  }
  for (const row of rows) {
    if (!row?.coolify_uuid) continue;
    result.checked += 1;
    // Motordaki iş yükü Coolify durumundan bağımsız çalışır; ayrıca denetlenir.
    if (row.resource_kind !== "DATABASE" && deps.stopEngine) await sweepEngine(row, () => deps.stopEngine(row.coolify_uuid));
    let status;
    try {
      const resource = await deps.getResource(row.resource_kind, row.coolify_uuid);
      status = resource?.status;
    } catch (error) {
      // Coolify'da artık yoksa çalışmıyordur; erişim hatası ise sonraki turda tekrar denenir.
      if (Number(error?.status) === 404) continue;
      result.unavailable += 1;
      continue;
    }
    if (!isRunningStatus(status)) continue;
    result.running += 1;
    try {
      await deps.stopResource(row.resource_kind, row.coolify_uuid);
      result.stopped += 1;
      await deps.markStopped(row).catch((error) => logger.warn(`[suspension-sweep] kayıt güncellenemedi (${String(row.resource_id).slice(0, 8)}): ${error?.message ?? error}`));
      logger.warn(`[suspension-sweep] askıdaki hesabın çalışan kaynağı durduruldu: account=${String(row.account_id).slice(0, 8)} kind=${row.resource_kind} id=${String(row.resource_id).slice(0, 8)} status=${String(status).slice(0, 24)}`);
    } catch (error) {
      result.failed.push({ kind: row.resource_kind, id: row.resource_id, reason: String(error?.message ?? error).slice(0, 80) });
      logger.error(`[suspension-sweep] OPS UYARISI askıdaki hesabın kaynağı durdurulamadı: account=${String(row.account_id).slice(0, 8)} kind=${row.resource_kind} id=${String(row.resource_id).slice(0, 8)}`);
    }
  }
  return result;
}
