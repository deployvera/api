// Arka plan dağıtım izleyicisi için "değişmeyeni atla" kapısı.
//
// İzleyici her turda (60 sn) her LIVE/FAILED dağıtım için Coolify'a iki istek atıyordu
// (getResource + son 3 derleme, tam loglarıyla). ~60 uygulamada bu, Coolify php-fpm'i
// sürekli ~1 çekirdekte tutuyordu (docs/ops/SERVER_LOAD_2026-11-23.md). Artık tur başında
// tek `/applications` listesi alınır; durağan bir satır yalnız sağlayıcı durumu ya da bizim
// durumumuz değiştiğinde veya son tam eşitlemeden bu yana `maxAgeMs` geçtiğinde eşitlenir.
// Geçiş durumları (QUEUED/BUILDING/...), taşınan kaynaklar, SERVICE türü ve listede
// görünmeyen uygulamalar her turda eskisi gibi tam eşitlenir.
// STOPPED: yapışkan-STOPPED onarımı (deployments.js healStickyStopped) bu kapıdan geçer; 10 dk'da bir satır.
const STABLE = new Set(["LIVE", "FAILED", "STOPPED"]);

export function createStableSyncGate({ maxAgeMs = 10 * 60_000, now = Date.now } = {}) {
  const seen = new Map();
  const providerStatus = (row, statuses) =>
    statuses && row.coolify_app_uuid ? statuses.get(row.coolify_app_uuid) : undefined;
  return {
    shouldSync(row, statuses) {
      if (!statuses || !STABLE.has(row.status) || row.resource_move_source_service_id) return true;
      if (row.coolify_resource_kind === "SERVICE") return true;
      const current = providerStatus(row, statuses);
      if (current === undefined) return true;
      const prev = seen.get(row.id);
      return !(prev && prev.providerStatus === current && prev.rowStatus === row.status
        && now() - prev.at < maxAgeMs);
    },
    /** Yalnız başarılı tam eşitlemeden sonra çağrılır. */
    record(row, statuses) {
      const current = providerStatus(row, statuses);
      // LIVE satırda sağlayıcı "exited" ise henüz doğrulanmadı (ikinci okuma bekleniyor): atlama kaydı açma.
      if (current === undefined || (row.status === "LIVE" && /^(exited|stopped|restarting)/i.test(current))) seen.delete(row.id);
      else seen.set(row.id, { providerStatus: current, rowStatus: row.status, at: now() });
    },
    forget(id) { seen.delete(id); },
    /** Artık izlenmeyen satırların izini sil (bellek sınırlı kalsın). */
    retain(ids) { for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id); },
    size() { return seen.size; },
  };
}
