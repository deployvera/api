/**
 * Hata takibi uygunluğu: YALNIZ ücretli planlar ve ücretli planın 14 günlük deneme dönemi.
 * Tek karar noktası; hem uçlar hem zamanlayıcı uzlaştırması bunu kullanır. En kısıtlayıcı yorum:
 *   - container-free                                                                           -> free_plan
 *   - deneme (is_trial) ve (süresi dolmuş ya da ACTIVE değil)                                   -> trial_ended
 *   - ACTIVE olmayan ücretli hizmet (askıda/iptal/sonlandırıldı) ya da konteyner olmayan plan     -> not_configured
 * Ücretli sayılan: is_trial=false ve plan container-free değil. Fiyatı 0 olan ücretli plan (yönetici hesabı, hediye hizmet,
 * eski kayıtlarda hediye işareti olmayanlar dahil) bilerek verilmiştir; tek ücretsiz plan container-free'dir.
 */
export function evaluateEligibility(service, now = new Date()) {
  if (!service) return { eligible: false, reason: "not_configured" };
  if (service.plan_id === "container-free") return { eligible: false, reason: "free_plan" };
  if (service.plan_kind && service.plan_kind !== "CONTAINER") return { eligible: false, reason: "not_configured" };
  if (service.is_trial) {
    const ends = service.period_ends_at ? new Date(service.period_ends_at).getTime() : NaN;
    const live = service.status === "ACTIVE" && Number.isFinite(ends) && ends > new Date(now).getTime();
    return live ? { eligible: true, reason: null } : { eligible: false, reason: "trial_ended" };
  }
  if (service.status !== "ACTIVE") return { eligible: false, reason: "not_configured" };
  return { eligible: true, reason: null };
}
