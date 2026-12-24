import crypto from "crypto";

/**
 * Yönetim kilidi jetonu: kullanıcı başına TEK anahtar (Redis).
 *
 * Eskiden her başarılı kilit açma jetonu yeniden üretip anahtarı eziyordu.
 * Aynı yönetici iki sekmede çalışırken biri kodla yeniden kilit açınca
 * diğer sekmenin elindeki jeton sunucuda anında ölüyor, o sekme "yönetim
 * kilitli" hatası alıyordu. Şimdi canlı bir kilit varsa yeni TOTP/parola
 * doğrulaması jetonu DEĞİŞTİRMEDEN yalnızca ömrünü yeniler: sekmelerin
 * elindeki jeton geçerli kalır. Çıkış/"şimdi kilitle" anahtarı siler, sonraki
 * açış yeni jeton üretir; yani iptal semantiği değişmez.
 *
 * `store` yalnızca set/get/expire kullanır (node-redis uyumlu).
 */
export async function grantUnlockToken(store, key, ttlSeconds) {
  const fresh = crypto.randomBytes(32).toString("base64url");
  // NX: yarışan iki kilit açma isteğinden yalnız biri jetonu yazar.
  const created = await store.set(key, fresh, { NX: true, EX: ttlSeconds });
  if (created) return { token: fresh, expiresInSeconds: ttlSeconds };

  const existing = await store.get(key);
  if (existing) {
    await store.expire(key, ttlSeconds);
    return { token: existing, expiresInSeconds: ttlSeconds };
  }
  // Anahtar tam bu arada süresi dolup silindi: bir kez daha yaz.
  await store.set(key, fresh, { EX: ttlSeconds });
  return { token: fresh, expiresInSeconds: ttlSeconds };
}
