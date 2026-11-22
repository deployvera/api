import net from "node:net";
import sql from "../config/db.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 10 * 60 * 1000;

/** Saklama süresi (gün). Varsayılan 365; en az 30. USER_IP_HISTORY_RETENTION_DAYS ile ayarlanır. */
export function ipRetentionDays(env = process.env) {
  const n = Number(env.USER_IP_HISTORY_RETENTION_DAYS);
  return Number.isFinite(n) && n >= 30 ? Math.floor(n) : 365;
}

/** Arama girdisini tam IPv4/IPv6 adresine indirger; geçersizse null (kısmi/joker eşleşme yok). */
export function normalizeIpQuery(raw) {
  let v = String(raw ?? "").trim().slice(0, 80);
  if (v.startsWith("::ffff:") && net.isIPv4(v.slice(7))) v = v.slice(7);
  return net.isIP(v) ? v.toLowerCase() : null;
}

export async function listUserIps(adminId, userId, limit = 200) {
  return sql`SELECT * FROM admin_user_ip_history(${adminId}, ${userId}, ${limit})`;
}

export async function listIpAccounts(adminId, ip, limit = 100) {
  return sql`SELECT * FROM admin_ip_accounts(${adminId}, ${ip}, ${limit})`;
}

export async function pruneUserIpHistory({ days = ipRetentionDays(), run = (d) => sql`SELECT user_ip_history_prune(${d}) AS n` } = {}) {
  const [row] = await run(days);
  const deleted = Number(row?.n ?? 0);
  if (deleted > 0) console.log(`[ip-history] saklama süresi dolan ${deleted} kayıt silindi`);
  return deleted;
}

/** Günlük saklama işi. USER_IP_HISTORY_PURGE_ENABLED=false temizliği durdurur (yasal saklama/inceleme). */
export function scheduleUserIpHistoryPrune(env = process.env) {
  if (env.USER_IP_HISTORY_PURGE_ENABLED === "false") {
    console.log("[ip-history] saklama temizliği kapalı (USER_IP_HISTORY_PURGE_ENABLED=false)");
    return;
  }
  const run = () => pruneUserIpHistory().catch((error) =>
    console.warn(`[ip-history] saklama temizliği başarısız: ${error.message}`));
  setTimeout(run, FIRST_RUN_DELAY_MS).unref();
  setInterval(run, DAY_MS).unref();
}
