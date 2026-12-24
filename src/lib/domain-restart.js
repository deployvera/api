// Alan adı değişikliğinden sonra yeniden başlatma kararı (saf; DB/Coolify yok).
// Yönlendirme etiketleri yeniden başlatmada yazılır; derleme sürerken yapılan değişiklik
// eski adresle başlamış bir derlemeyi etkilemez, bu yüzden canlıya çıkınca bir kez daha başlatılır.

const IN_FLIGHT = new Set(["QUEUED", "BUILDING", "STARTING"]);

/** "restart": hemen yeniden başlat · "defer": canlıya çıkınca başlat · "none": yapılacak bir şey yok. */
export function domainRestartAction(status) {
  if (status === "LIVE") return "restart";
  if (IN_FLIGHT.has(status)) return "defer";
  return "none";
}

/** Durum LIVE'a geçerken bekleyen yeniden başlatma çalıştırılmalı mı? */
export function shouldRunPendingDomainRestart({ before, status, published }) {
  return before?.domain_restart_pending === true
    && status === "LIVE"
    && before.status !== "LIVE"
    && published === true;
}
