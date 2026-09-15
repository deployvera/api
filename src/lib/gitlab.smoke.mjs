import * as gitlab from "./gitlab-crypto.js";

const key = gitlab.generateDeployKey();
if (!key.privateKey.includes("BEGIN PRIVATE KEY") || !key.publicKey.startsWith("ssh-ed25519 ")) {
  console.error("✗ GitLab deploy key geçerli biçimde üretilemedi");
  process.exit(1);
}

const encoded = key.publicKey.split(" ")[1];
if (!encoded || Buffer.from(encoded, "base64").length < 40) {
  console.error("✗ GitLab OpenSSH açık anahtarı bozuk");
  process.exit(1);
}

if (gitlab.webhookSecretHash("a") === gitlab.webhookSecretHash("b")) {
  console.error("✗ GitLab webhook sırları ayırt edilemiyor");
  process.exit(1);
}

console.log("✓ GitLab deploy key ve webhook yardımcıları doğrulandı");
