import crypto from "crypto";

export const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

export function importDevicePublicKey(encoded) {
  const value = String(encoded || "").trim();
  if (!/^[A-Za-z0-9+/=]+$/.test(value) || value.length < 300 || value.length > 1200) {
    throw new Error("Invalid device public key");
  }
  const key = crypto.createPublicKey({ key: Buffer.from(value, "base64"), format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "rsa" || Number(key.asymmetricKeyDetails?.modulusLength || 0) < 2048) {
    throw new Error("Device key must be RSA-2048 or stronger");
  }
  return key.export({ type: "spki", format: "pem" }).toString();
}

export const actionPayload = ({ nonce, method, path, bodyHash }) =>
  ["deployvera-mobile-action-v1", nonce, String(method).toUpperCase(), path, bodyHash].join("\n");

export function verifyActionSignature(publicKeyPem, payload, encodedSignature) {
  const signature = String(encodedSignature || "");
  if (!/^[A-Za-z0-9+/=]+$/.test(signature) || signature.length > 1000) return false;
  try {
    return crypto.verify("RSA-SHA256", Buffer.from(payload), publicKeyPem, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

