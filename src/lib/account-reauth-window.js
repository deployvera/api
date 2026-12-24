// Hesap yeniden doğrulaması sonrası kısa, MUTLAK (kayan olmayan) pencere kuralları.
// Yalnız düşük/orta riskli niyetler pencereye girer; parola, hesap, ödeme, token,
// 2FA, veritabanı sırrı, silme gibi yüksek riskli işlemler her seferinde şifre ister.

const DEFAULT_SECONDS = 5 * 60;
const MAX_SECONDS = 10 * 60;

/** ACCOUNT_REAUTH_WINDOW_SECONDS: geçersiz/aşırı değer güvenli varsayılana/üst sınıra iner. */
export function windowSeconds(raw = process.env.ACCOUNT_REAUTH_WINDOW_SECONDS) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1) return DEFAULT_SECONDS;
  return Math.min(Math.floor(value), MAX_SECONDS);
}

// shortcut: kapsam sabit liste; yeni niyet eklemek için kodda bilinçli satır gerekir.
const WINDOW_INTENTS = [
  ["GET", /^\/deployments\/[^/?#]+\/(?:logs|sensitive-logs|builds\/[^/?#]+|log-archive(?:\/\d{4}-\d\d-\d\d)?)$/], // derleme/çalışma günlüğü
  ["GET", /^\/managed-databases\/[^/?#]+\/logs$/], // veritabanı günlüğü (yalnız okuma)
  ["GET", /^\/deployments\/[^/?#]+\/envs$/], // ortam değişkenlerini görüntüleme
  ["POST", /^\/deployments\/[^/?#]+\/envs(?:\/bulk)?$/], // ekleme/toplu güncelleme
  ["DELETE", /^\/deployments\/[^/?#]+\/envs\/[^/?#]+$/], // tek değişken silme
];

export function isWindowIntent(method, path) {
  const m = String(method).toUpperCase();
  const p = String(path);
  return WINDOW_INTENTS.some(([wm, re]) => wm === m && re.test(p));
}
