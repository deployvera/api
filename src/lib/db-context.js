import sql from "../config/db.js";

/**
 * Sorguları kullanıcı bağlamında çalıştırır.
 *
 * RLS politikaları `app.user_id` oturum değişkenine bakıyor (bkz.
 * db/003_rls.sql). Değişkeni işlem içinde `set_config(..., true)` ile
 * ayarlıyoruz: işlem bitince kendiliğinden düşer, yani havuzdaki bağlantı
 * bir sonraki isteğe önceki kullanıcının kimliğiyle gitmez.
 *
 * Kimliğin nereden geldiği kritik: yalnızca imzalı jetondan çözülmüş
 * kullanıcı kimliği verilmeli (bkz. lib/session.js). İstemcinin gönderdiği
 * bir id buraya girerse RLS'in hiçbir anlamı kalmaz.
 */
export function withUser(userId, fn) {
  return sql.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${String(userId)}, true)`;
    return fn(tx);
  });
}
