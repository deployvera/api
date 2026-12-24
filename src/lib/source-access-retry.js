// Platform kaynaklı (Gitea proxy 5xx / bağlantı) `source_access` derleme hatası için TEK SEFERLİK
// otomatik yeniden deneme. Kimlik/yetki hatalarında asla çağrılmaz (çağıran isPlatformSourceAccessFailure
// ile süzer). Her (dağıtım, build) için Redis anahtarıyla bir kez; yeni build ayrı anahtar alır.

export const SOURCE_ACCESS_RETRY_DELAY_MS = 30_000;
const SETTLE_MS = 90_000; // Tetiklemeden sonra yeni build kaydı listeye düşene kadar "FAILED" göstermemek için
const TTL_SECONDS = 7 * 24 * 60 * 60;

/** -> "wait" (bekle/QUEUED göster) | "fire" (şimdi yeniden dene, yalnız bir kez) | "none" (deneme yapma). */
export async function sourceAccessRetryStep(redis, key, { delayMs = SOURCE_ACCESS_RETRY_DELAY_MS, now = Date.now } = {}) {
  try {
    const first = await redis.set(key, String(now() + delayMs), { NX: true, EX: TTL_SECONDS });
    if (first === "OK") return "wait";
    const due = Number(await redis.get(key));
    if (!Number.isFinite(due) || due <= 0) return "none";
    if (now() < due) return "wait";
    const claimed = await redis.set(`${key}:fired`, String(now()), { NX: true, EX: TTL_SECONDS });
    if (claimed === "OK") return "fire";
    const firedAt = Number(await redis.get(`${key}:fired`));
    return Number.isFinite(firedAt) && now() - firedAt < SETTLE_MS ? "wait" : "none";
  } catch {
    return "none"; // Redis yoksa güvenli taraf: yeniden deneme yok, normal FAILED akışı
  }
}
