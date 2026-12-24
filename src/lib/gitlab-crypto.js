import crypto from "node:crypto";

function sshBlob(type, bytes) {
  const name = Buffer.from(type);
  const size = (value) => {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32BE(value.length);
    return buffer;
  };
  return Buffer.concat([size(name), name, size(bytes), bytes]);
}

export function generateDeployKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const raw = spki.subarray(-32);
  return {
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: `ssh-ed25519 ${sshBlob("ssh-ed25519", raw).toString("base64")} DeployVera`,
  };
}

export const webhookSecretHash = (secret) =>
  crypto.createHash("sha256").update(String(secret)).digest("hex");
