import crypto from "node:crypto";
import { blindIndex } from "../config/crypto.js";

// A repository-scoped credential from the server key, not the user's token,
// so rotating the Gitea token does not invalidate stored Coolify clone URLs.
export function clonePassword(userId, repositoryId) {
  return blindIndex(`deployvera:gitea-clone:v1:${userId}:${repositoryId}`);
}

export function validCloneAuthorization(header, userId, repositoryId) {
  if (!/^Basic [A-Za-z0-9+/=]+$/.test(String(header || ""))) return false;
  const value = Buffer.from(header.slice(6), "base64").toString("utf8");
  const password = value.startsWith("deployvera:") ? value.slice(11) : "";
  const expected = clonePassword(userId, repositoryId);
  return /^[a-f0-9]{64}$/.test(password)
    && crypto.timingSafeEqual(Buffer.from(password), Buffer.from(expected));
}

export function cloneOperation(method, operation, service) {
  return (method === "GET" && operation === "info/refs" && service === "git-upload-pack")
    || (method === "POST" && operation === "git-upload-pack" && !service);
}
