// 100. aktif doğrulanmış kullanıcı ödülü (db/190). E-posta doğrulaması başarılı olunca çağrılır;
// eşik geçilmemişse ya da ödül verilmişse hiçbir şey yapmaz. Hata doğrulamayı asla bozmaz.
import sql from "../config/db.js";
import { sendAdminUserMilestoneMail, sendUserMilestoneMail } from "./mailer.js";

export const USER_MILESTONE = Number(process.env.USER_MILESTONE || 100);

export async function awardUserMilestone(userId, {
  db = sql,
  milestone = USER_MILESTONE,
  sendUser = sendUserMilestoneMail,
  sendAdmin = sendAdminUserMilestoneMail,
  logger = console,
} = {}) {
  if (!Number.isInteger(milestone) || milestone <= 0) return { awarded: false };
  const [row] = await db`SELECT * FROM award_user_milestone(${userId}::uuid, ${milestone})`;
  if (!row) return { awarded: false };
  let delivered = false;
  try {
    const res = await sendUser({ userId, to: row.recipient_email, name: row.recipient_name, lang: row.recipient_language || "en", milestone: row.milestone });
    delivered = res?.delivered === true;
  } catch (error) {
    logger.warn(`[user-milestone] kutlama e-postası gönderilemedi: ${error.message}`);
  }
  await Promise.resolve(sendAdmin({ milestone: row.milestone, activeUsers: row.active_users, email: row.recipient_email, delivered }))
    .catch((error) => logger.warn(`[user-milestone] yönetici bildirimi gönderilemedi: ${error.message}`));
  logger.log?.(`[user-milestone] ${row.milestone}. aktif kullanıcı ödülü verildi (aktif: ${row.active_users})`);
  return { awarded: true, milestone: row.milestone, delivered };
}
