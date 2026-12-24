// Nixpacks -> Railpack otomatik geçişi bir DENEME'dir: tek yeniden derleme de başarısız olursa yalnız bizim yaptığımız
// değişiklik geri alınır (yöntem + bizim eklediğimiz sürüm değişkeni). Başarılıysa kalıcı olur.
// Kayıt Redis'te tutulur (7 gün); geri alınınca aynı geçiş 7 gün boyunca tekrar denenmez.

export const TRIAL_TTL_SECONDS = 7 * 24 * 60 * 60;
export const trialKey = (uuid) => `build-envfix-trial:${uuid}`;
export const revertedKey = (uuid) => `build-envfix-reverted:${uuid}`;
export const noteKey = (uuid) => `build-envfix-note:${uuid}`;

const NOTE = {
  tr: "Railpack denemesi de başarısız oldu, Nixpacks'e geri alındı. Yalnız bizim yaptığımız değişiklik geri alındı (derleme yöntemi ve eklediğimiz sürüm değişkeni); asıl hatayı derleme günlüğündeki ilk hata satırından bakın.",
  en: "The Railpack attempt also failed, so the project was switched back to Nixpacks. Only our own change was undone (the build method and the version variable we added); check the first error line in the build log for the real cause.",
};
export const revertNote = () => ({ severity: "warn", code: "railpack_trial_reverted", message: NOTE, kb: "node_version", learned: true });

/** Deneme kaydı: geçişten önceki durum, değişken bizim mi eklendi (varsa eski değeri). */
export function trialRecord({ from, to, key, existing, at = new Date().toISOString() }) {
  return { from, to, key, existed: Boolean(existing), previous: existing?.value ?? null, at };
}

/**
 * Deneme sonrası ilk bitmiş derlemeye bakar. Başarısızsa geri alır ve true döner; başarılıysa kaydı siler (kalıcı).
 * @param {object} io redis (get/set/del), builds(uuid), patchApplication, setBuildEnv, deleteEnvByKey, logger
 */
export async function settleTrial(uuid, io) {
  const raw = await io.redis.get(trialKey(uuid));
  if (!raw) return false;
  const trial = JSON.parse(raw);
  const after = (await io.builds(uuid))
    .filter((build) => Date.parse(build.created_at || 0) > Date.parse(trial.at))
    .sort((a, b) => Date.parse(a.created_at || 0) - Date.parse(b.created_at || 0))[0];
  if (!after) return false;
  await io.redis.del(trialKey(uuid));
  if (!["failed", "error"].includes(String(after.status).toLowerCase())) return false; // kaldı
  await io.patchApplication(uuid, { build_pack: trial.from });
  if (!trial.existed) await io.deleteEnvByKey(uuid, trial.key);
  else if (trial.previous !== null) await io.setBuildEnv(uuid, trial.key, trial.previous);
  await io.redis.set(revertedKey(uuid), "1", { EX: TRIAL_TTL_SECONDS });
  await io.redis.set(noteKey(uuid), "1", { EX: TRIAL_TTL_SECONDS });
  io.logger.log(`[auto-heal] ${String(uuid).slice(0, 8)}: Railpack denemesi başarısız, ${trial.from}'e geri alındı`);
  return true;
}
