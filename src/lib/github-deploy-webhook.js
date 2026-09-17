import crypto from "node:crypto";

export function verifyGitHubWebhookSignature(rawBody, signature, secret) {
  if (!secret || !signature?.startsWith("sha256=")) return false;
  const expected = `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  const received = Buffer.from(signature);
  const expectedBytes = Buffer.from(expected);
  return received.length === expectedBytes.length && crypto.timingSafeEqual(received, expectedBytes);
}

/**
 * İmzalı GitHub push gövdesinden yalnızca kanonik depo ve dal kimliğini
 * çıkarır. Hangi deployment'ların tetikleneceği sabit environment listesiyle
 * değil veritabanındaki güncel repo+dal eşleşmesiyle belirlenir.
 */
export function pushCoordinates(payload) {
  if (!payload || payload.deleted || typeof payload.ref !== "string") return null;
  if (!payload.ref.startsWith("refs/heads/")) return null;

  const fullName = String(payload.repository?.full_name || "");
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(fullName)) return null;

  const branch = payload.ref.slice("refs/heads/".length);
  if (
    !branch ||
    branch.length > 100 ||
    !/^[a-z0-9][a-z0-9._/-]*$/i.test(branch) ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.endsWith("/") ||
    branch.endsWith(".")
  ) {
    return null;
  }

}
