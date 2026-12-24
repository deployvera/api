#!/usr/bin/env node
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const STATE_FILE = "/state/identity.json";
const SSH_COMMAND = "ssh -i /run/secrets/repository_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/run/secrets/known_hosts";
const apiBase = String(process.env.DEPLOYVERA_API_URL || "").replace(/\/+$/, "");
const repository = String(process.env.CONNECTOR_REPOSITORY || "").trim();
const branch = String(process.env.CONNECTOR_BRANCH || "main").trim();

function required(name, value) {
  if (!value) throw new Error(`${name} tanımlı değil`);
  return value;
}

function validateConfiguration() {
  required("DEPLOYVERA_API_URL", apiBase);
  const api = new URL(apiBase);
  if (api.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(api.hostname)) {
    throw new Error("DEPLOYVERA_API_URL HTTPS olmalı");
  }
  required("CONNECTOR_REPOSITORY", repository);
  const repo = new URL(repository);
  if (!["ssh:", "http:", "https:"].includes(repo.protocol) || !repo.hostname || !repo.pathname) {
    throw new Error("CONNECTOR_REPOSITORY ssh://, http:// veya https:// adresi olmalı");
  }
  if (repo.protocol === "ssh:" && !repo.username) {
    throw new Error("SSH repo adresinde kullanıcı adı gerekli");
  }
  if (repo.protocol !== "ssh:" && (repo.username || repo.password)) {
    throw new Error("HTTP(S) repo adresinde kimlik bilgisi taşınamaz");
  }
  if (!/^[a-z0-9][a-z0-9._/-]*$/i.test(branch) || branch.includes("..") || branch.includes("//")) {
    throw new Error("CONNECTOR_BRANCH geçersiz");
  }
  return repo;
}

async function requestJson(url, options) {
  const response = await fetch(url, options);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${result.code || response.status}: ${result.status || "istek başarısız"}`);
  return result;
}

async function identity() {
  try {
    return JSON.parse(await readFile(STATE_FILE, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const code = required("CONNECTOR_ENROLLMENT_CODE", process.env.CONNECTOR_ENROLLMENT_CODE);
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const result = await requestJson(`${apiBase}/api/connector/enroll`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, publicKey, repositoryUrl: repository }),
  });
  const state = { connectorId: result.connector.id, privateKey, repositoryUrl: repository };
  await mkdir(path.dirname(STATE_FILE), { recursive: true });
  await writeFile(STATE_FILE, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  return state;
}

async function sync() {
  const repo = validateConfiguration();
  const state = await identity();
  if (state.repositoryUrl !== repository) {
    throw new Error("Kayıtlı repo ile CONNECTOR_REPOSITORY farklı; yönetici yeni kayıt kodu üretmeli");
  }
  const temp = await mkdtemp(path.join(os.tmpdir(), "deployvera-connector-"));
  const mirror = path.join(temp, "repository.git");
  const bundle = path.join(temp, "repository.bundle");
  try {
    // Sabit argüman dizisi kullanılır; repo adresi hiçbir zaman shell'e verilmez.
    await execFileAsync("git", ["clone", "--mirror", repository, mirror], {
      timeout: 10 * 60_000,
      env: {
        ...process.env,
        ...(repo.protocol === "ssh:" ? { GIT_SSH_COMMAND: SSH_COMMAND } : {}),
      },
      maxBuffer: 8 * 1024 * 1024,
    });
    const ref = `refs/heads/${branch}`;
    const { stdout } = await execFileAsync("git", ["--git-dir", mirror, "rev-parse", ref], { timeout: 30_000 });
    const commit = stdout.trim().toLowerCase();
    await execFileAsync("git", ["--git-dir", mirror, "bundle", "create", bundle, "--all"], { timeout: 10 * 60_000 });
    const body = await readFile(bundle);
    const digest = crypto.createHash("sha256").update(body).digest("hex");
    const timestamp = Math.floor(Date.now() / 1000);
    const payload = `${state.connectorId}\n${timestamp}\n${digest}`;
    const signature = crypto.sign(null, Buffer.from(payload), state.privateKey).toString("base64url");
    const response = await requestJson(`${apiBase}/api/connector/sync`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "x-connector-id": state.connectorId,
        "x-connector-timestamp": String(timestamp),
        "x-connector-digest": digest,
        "x-connector-signature": signature,
        "x-connector-commit": commit,
      },
      body,
    });
    console.log(`✓ ${response.sync.commit} eşitlendi (${response.sync.bytes} byte)`);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (process.argv[2] !== "sync") throw new Error("Pilot yalnız 'sync' komutunu destekler");
await sync();
