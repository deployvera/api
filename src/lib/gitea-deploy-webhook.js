import crypto from "node:crypto";

export function verifyGiteaWebhookSignature(rawBody, signature, secret) {
  if (!secret || !/^[a-f0-9]{64}$/i.test(String(signature || ""))) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const received = Buffer.from(String(signature).toLowerCase());
  const expectedBytes = Buffer.from(expected);
  return received.length === expectedBytes.length && crypto.timingSafeEqual(received, expectedBytes);
}

export function giteaPushCoordinates(payload) {
  if (!payload || payload.deleted === true || typeof payload.ref !== "string") return null;
  if (!payload.ref.startsWith("refs/heads/")) return null;
  const fullName = String(payload.repository?.full_name || "");
  const branch = payload.ref.slice("refs/heads/".length);
  const commit = String(payload.after || "");
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(fullName)) return null;
  if (!/^[0-9a-f]{40}$/i.test(commit)) return null;
  if (!branch || branch.length > 100 || !/^[a-z0-9][a-z0-9._/-]*$/i.test(branch) || branch.includes("..") || branch.includes("//") || branch.endsWith("/") || branch.endsWith(".")) return null;
  return { fullName, branch, commit };
}

/**
 * Depoya özel sırla imzalanmış istekte (signedRepositoryId != null) imzalanan repository.id ile
 * hedefin source_project_id değeri eşleşmelidir; full_name saldırgan denetimindedir. Paylaşılan
 * sistem sırrıyla imzalı (yalnız yönetici sistem webhook'u) istekte signedRepositoryId null kalır.
 */
export function giteaTargetMatchesSignedRepository(target, signedRepositoryId) {
  if (signedRepositoryId === null || signedRepositoryId === undefined) return true;
  return String(target?.source_provider || "").toUpperCase() === "GITEA"
    && Number(target.source_project_id) === Number(signedRepositoryId);
}
