import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { buildFailureDiagnosis, isPlatformSourceAccessFailure } from "./build-failure-diagnosis.js";
import { sourceAccessRetryStep } from "./source-access-retry.js";

// Platform imzası (5xx / bağlantı) yeniden denenir; kimlik/yetki hataları ASLA.
const platform = [
  "fatal: unable to access 'https://api.example/api/gitea/git/x/1/': The requested URL returned error: 504",
  "fatal: unable to access 'https://api.example/x/': The requested URL returned error: 503",
  "fatal: unable to access 'http://192.168.10.7:81/a/b.git/': Failed to connect to 192.168.10.7 port 81 after 129000 ms: Couldn't connect to server",
  JSON.stringify([{ output: "fatal: unable to access 'https://x/': Connection timed out" }]),
];
for (const log of platform) {
  assert.equal(buildFailureDiagnosis(log).code, "source_access", log);
  assert.equal(isPlatformSourceAccessFailure(log), true, log);
}
const user = [
  "remote: Repository not found.\nfatal: Authentication failed for 'https://x/a.git/'",
  "git@host: Permission denied (publickey).",
  "fatal: could not read Username for 'https://x': No such device or address",
  "fatal: unable to access 'https://x/': The requested URL returned error: 403",
  "fatal: unable to access 'https://x/': The requested URL returned error: 401",
  "fatal: Authentication failed ... Failed to connect to host port 81", // kimlik imzası baskındır
  "npm ERR! build failed", // source_access bile değil
];
for (const log of user) assert.equal(isPlatformSourceAccessFailure(log), false, log);

// Tek seferlik koruma: ilk görüş bekletir, 30 sn sonra TEK kez "fire", sonra yalnız yerleşme süresi "wait".
const store = new Map();
const redis = {
  async set(key, value, { NX } = {}) { if (NX && store.has(key)) return null; store.set(key, value); return "OK"; },
  async get(key) { return store.get(key) ?? null; },
};
let clock = 5_000_000;
const now = () => clock;
const step = () => sourceAccessRetryStep(redis, "k", { now });
assert.equal(await step(), "wait");
clock += 29_000; assert.equal(await step(), "wait", "30 sn dolmadan");
clock += 2_000; assert.equal(await step(), "fire", "30 sn sonra");
assert.equal(await step(), "wait", "tetiklendi, yeni build listeye düşene kadar");
clock += 100_000; assert.equal(await step(), "none", "ikinci kez asla");
assert.equal(await step(), "none");
// Başka build: ayrı anahtar, yeniden bir kez hakkı.
assert.equal(await sourceAccessRetryStep(redis, "k2", { now }), "wait");
// Eşzamanlı iki izleyici yalnız bir "fire" alır.
const race = new Map();
const raceRedis = { async set(k, v, { NX } = {}) { if (NX && race.has(k)) return null; race.set(k, v); return "OK"; }, async get(k) { return race.get(k) ?? null; } };
await sourceAccessRetryStep(raceRedis, "r", { now });
clock += 31_000;
const results = await Promise.all([1, 2, 3].map(() => sourceAccessRetryStep(raceRedis, "r", { now })));
assert.equal(results.filter((r) => r === "fire").length, 1);
// Redis hatası: yeniden deneme yok.
assert.equal(await sourceAccessRetryStep({ set: async () => { throw new Error("down"); } }, "x", { now }), "none");

const deployments = await readFile(new URL("./deployments.js", import.meta.url), "utf8");
assert.match(deployments, /diagnosis\.code === "source_access" && COOLIFY_BUILD_ID\.test\(buildId\) && isPlatformSourceAccessFailure\(latest\?\.logs\)/);
console.log("✓ Platform source_access build is retried once after ~30 s; auth errors never");
