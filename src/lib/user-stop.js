// Elle durdurma bilinçli bir duraklamadır (db/242_user_stop_hold.sql).
// - Durdur (müşteri/yönetici) bayrağı koyar; push'lar derlenmez, son commit "bekliyor" olarak saklanır.
// - Bayrak açıkken çalışmayan uygulama sessizce STOPPED kalır: sağlık e-postası ve oto-onarım tetiklenmez.
// - STOPPED dışındaki her durum geçişi (Başlat, Yayınla, geri alma, dışarıdan başlatma) bayrağı kaldırır.
//   Coolify'da start git'ten yeniden derleme kuyruğa aldığı için bekleyen commit Başlat ile kendiliğinden yayınlanır.

/** Push durdurulmuş uygulamaya aitse derlenmez; commit bekleyen olarak yazılır. */
export async function holdPushIfStopped(appUuid, commit, { db } = {}) {
  const sql = db ?? (await import("../config/db.js")).default;
  const [row] = await sql`SELECT hold_push_for_stopped_deployment(${String(appUuid)}, ${String(commit || "")}) AS held`;
  return row?.held === true;
}
