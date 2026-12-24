import { withUser as defaultWithUser } from "./db-context.js";
import { invalidateGiteaCloneAccess } from "./gitea-clone-state.js";

/**
 * Hesap güvenlik olaylarında (parola sıfırlama/değiştirme, çıkış, MFA kapatma, askıya alma)
 * kullanıcının TÜM kişisel erişim anahtarları (dvp_) ve OAuth bağlantıları (dvo_) iptal edilir.
 * Oturum/JWT iptali bunları kapsamaz; aksi hâlde çalınmış bir ajan jetonu olaydan sonra da yaşar.
 * OAuth erişim/yenileme jetonları bağlantı satırının `revoked_at` değerine bağlıdır
 * (db/145 `pat_authenticate` / `oauth_refresh`).
 * -> { tokens, grants }
 */
export async function revokeAllAgentCredentials(userId, { withUser = defaultWithUser } = {}) {
  if (!userId) return { tokens: 0, grants: 0 };
  const result = await withUser(userId, async (tx) => {
    const tokens = await tx`
      UPDATE personal_access_tokens SET revoked_at = now()
      WHERE user_id = ${userId} AND revoked_at IS NULL RETURNING id`;
    const grants = await tx`
      UPDATE oauth_grants SET revoked_at = now()
      WHERE user_id = ${userId} AND revoked_at IS NULL RETURNING id`;
    return { tokens: tokens.length, grants: grants.length };
  });
  // Parola/MFA/askıya alma/çıkış olayları Gitea klon önbelleğini de (60 sn) hemen düşürür.
  if (withUser === defaultWithUser) await invalidateGiteaCloneAccess(userId);
  return result;
}
