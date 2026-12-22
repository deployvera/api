// Proje paylaşımı rol politikası (migration 208). Varsayılan RET: listede olmayan her
// yöntem + alt yol paylaşılan kişiye kapalıdır. Sahip ve hizmet ortağı bu denetime girmez.
export const SHARE_ROLES = ["VIEWER", "DEVELOPER", "MANAGER"];
const RANK = { VIEWER: 1, DEVELOPER: 2, MANAGER: 3 };
const SEG = "[^/]+";

// [yöntemler, /deployments/:id sonrası alt yol deseni, en düşük rol]
const RULES = [
  // Görüntüleyen: durum, build geçmişi, loglar ve tanılama. Ortam değişkenleri ve önizleme parolası yok.
  [["GET", "HEAD"], "", "VIEWER"],
  [["GET", "HEAD"], "/access", "VIEWER"],
  [["GET", "HEAD"], "/builds", "VIEWER"],
  [["GET", "HEAD"], `/builds/${SEG}`, "VIEWER"],
  [["GET", "HEAD"], `/builds/${SEG}/resource-usage`, "VIEWER"],
  [["GET", "HEAD"], "/commit-status", "VIEWER"],
  [["GET", "HEAD"], "/logs", "VIEWER"],
  [["GET", "HEAD"], "/log-archive", "VIEWER"],
  [["GET", "HEAD"], `/log-archive/${SEG}`, "VIEWER"],
  [["GET", "HEAD"], "/runtime-diagnosis", "VIEWER"],
  [["GET", "HEAD"], "/traffic", "VIEWER"],
  [["GET", "HEAD"], "/security", "VIEWER"],
  [["GET", "HEAD"], "/preflight", "VIEWER"],
  [["GET", "HEAD"], "/build-settings", "VIEWER"],
  [["GET", "HEAD"], "/client-ip-mode", "VIEWER"],
  [["GET", "HEAD"], "/public-port", "VIEWER"],
  [["GET", "HEAD"], "/rollback-options", "VIEWER"],
  [["GET", "HEAD"], "/repository-branches", "VIEWER"],
  [["GET", "HEAD"], "/repository-commits", "VIEWER"],
  // Paylaşılan kişi kendi erişimini bırakabilir (rota yalnız kendi kaydını siler).
  [["DELETE"], "/shares/me", "VIEWER"],
  // Geliştirici: yayınlama, başlat/durdur/yeniden başlat, geri alma.
  [["POST"], "/deploy", "DEVELOPER"],
  [["POST"], "/start", "DEVELOPER"],
  [["POST"], "/stop", "DEVELOPER"],
  [["POST"], "/restart", "DEVELOPER"],
  [["POST"], "/sync", "DEVELOPER"],
  [["POST"], `/builds/${SEG}/cancel`, "DEVELOPER"],
  [["POST"], `/builds/${SEG}/rollback`, "DEVELOPER"],
  [["POST"], `/repository-commits/${SEG}/deploy`, "DEVELOPER"],
  // Yönetici: ortam değişkenleri, alan adı, ayarlar ve terminal. Silme, hizmet taşıma ve
  // paylaşım yönetimi yalnız sahipte kalır.
  [["GET", "HEAD"], "/envs", "MANAGER"],
  [["POST"], "/envs", "MANAGER"],
  [["POST"], "/envs/apply", "MANAGER"],
  [["POST"], "/envs/bulk", "MANAGER"],
  [["DELETE"], `/envs/${SEG}`, "MANAGER"],
  [["GET", "HEAD"], "/preview-auth", "MANAGER"],
  [["PATCH"], "/preview-auth", "MANAGER"],
  [["PATCH"], "", "MANAGER"],
  [["PATCH"], "/auto-deploy", "MANAGER"],
  [["PATCH"], "/build-settings", "MANAGER"],
  [["PATCH"], "/domain", "MANAGER"],
  [["DELETE"], "/domain", "MANAGER"],
  [["POST"], "/domain/verification", "MANAGER"],
  [["PATCH"], "/exposure", "MANAGER"],
  [["PUT"], "/client-ip-mode", "MANAGER"],
  [["PUT"], "/dependency-patch", "MANAGER"],
  [["PUT"], "/public-port", "MANAGER"],
  [["DELETE"], "/public-port", "MANAGER"],
  [["POST"], "/workspace", "MANAGER"],
].map(([methods, pattern, role]) => ({ methods, re: new RegExp(`^${pattern}$`), role }));

/** `/deployments/<id>/x/y` yolundan `/x/y` alt yolunu çıkarır; eşleşmezse null. */
export function deploymentSubpath(path) {
  const match = /^\/+deployments\/+[^/]+(\/.*)?$/i.exec(String(path || ""));
  if (!match) return null;
  return (match[1] || "").replace(/\/+/g, "/").replace(/\/$/, "");
}

/** Rol bu isteğe izin veriyor mu? Bilinmeyen rol, yöntem ya da yol → false. */
export function shareRoleAllows(role, method, subpath) {
  const rank = RANK[role];
  if (!rank || subpath === null || subpath === undefined) return false;
  const verb = String(method || "").toUpperCase();
  return RULES.some((rule) => rule.methods.includes(verb) && rule.re.test(subpath) && rank >= RANK[rule.role]);
}

/** Panelde düğmeleri göstermek için rol yetenekleri (sunucu her istekte yine denetler). */
export function shareCapabilities(role) {
  if (role === "OWNER") return { role, view: true, deploy: true, manage: true, share: true, delete: true };
  const rank = RANK[role] || 0;
  return { role, view: rank >= 1, deploy: rank >= 2, manage: rank >= 3, share: false, delete: false };
}
