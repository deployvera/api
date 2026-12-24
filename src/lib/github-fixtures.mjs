// Test düzeneği: gerçek github.js'i Redis/veritabanı/şifreleme olmadan yükler ve
// GitHub'ı sahte bir fetch ile taklit eder (kota, ETag, 304, gerçek 403 başlıkları).
// Üretim koduna girmez; yalnız *.smoke.mjs dosyaları kullanır.
import { register } from "node:module";
import crypto from "node:crypto";

const STUBS = {
  "../config/redis.js": "export default globalThis.__ghStub.redis;",
  "../config/crypto.js": "export const encrypt = (v) => v; export const decrypt = (v) => v;",
  "./db-context.js": "export const withUser = (id, fn) => fn(globalThis.__ghStub.tx(id));",
  dotenv: "export default { config() {} };",
};
const hooks = `
const STUBS = ${JSON.stringify(STUBS)};
export async function resolve(specifier, context, next) {
  if (Object.hasOwn(STUBS, specifier) && /github\\.js$/.test(context.parentURL || "")) {
    return { url: "data:text/javascript," + encodeURIComponent(STUBS[specifier]), shortCircuit: true };
  }
  return next(specifier, context);
}`;

/** Sahte Redis: yalnız INCR/DECR/MULTI/GET/SET/DEL/sendCommand; `down` iken her çağrı reddedilir. */
export function createFakeRedis() {
  const store = new Map();
  const fake = { down: false, hang: false, calls: 0, store };
  const guard = async () => {
    fake.calls += 1;
    if (fake.hang) await new Promise(() => {});
    if (fake.down) throw new Error("redis down");
  };
  fake.incr = async (key) => { await guard(); const n = (Number(store.get(key)) || 0) + 1; store.set(key, String(n)); return n; };
  fake.decr = async (key) => { await guard(); const n = (Number(store.get(key)) || 0) - 1; store.set(key, String(n)); return n; };
  fake.expire = async () => { await guard(); return 1; };
  fake.get = async (key) => { await guard(); return store.get(key) ?? null; };
  fake.set = async (key, value) => { await guard(); store.set(key, value); return "OK"; };
  fake.del = async (key) => { await guard(); store.delete(key); return 1; };
  fake.sendCommand = async () => { await guard(); return null; };
  fake.multi = () => {
    const ops = [];
    const chain = {
      incr: (key) => { ops.push(() => fake.incr(key)); return chain; },
      expire: (key) => { ops.push(() => fake.expire(key)); return chain; },
      exec: async () => { const out = []; for (const op of ops) out.push(await op()); return out; },
    };
    return chain;
  };
  return fake;
}

export const clock = { now: 1_800_000_000_000 };
export const advance = (ms) => { clock.now += ms; };

/** GitHub kotaları: belirteç başına 5000/saat, anonim 60/saat; 304 kotadan düşmez. */
export function createFakeGitHub({ installations = 2, reposPerInstallation = 20, userLimit = 5000, anonLimit = 60 } = {}) {
  const world = {
    calls: [], billable: 0, rateLimited: 0, notModified: 0, inFlight: new Map(), maxInFlight: 0,
    used: new Map(), windowStart: new Map(), commitHeads: new Map(), failWith: null, latencyMs: 0,
  };
  const repos = [];
  for (let i = 1; i <= installations; i += 1) {
    for (let j = 1; j <= reposPerInstallation; j += 1) repos.push({ installation: i * 11, owner: `acme${i}`, name: `app-${i}-${j}` });
  }
  world.repos = repos;
  const repoJson = (r) => ({ id: r.installation * 1000 + r.name.length, full_name: `${r.owner}/${r.name}`, html_url: `https://github.com/${r.owner}/${r.name}`, private: true, default_branch: "main", owner: { login: r.owner } });
  const commitsFor = (fullName, sha) => {
    const head = world.commitHeads.get(fullName) ?? "a".repeat(40);
    const list = sha && /^[a-f\d]{40}$/.test(sha) ? [sha, "0".repeat(40)] : [head, "b".repeat(40)];
    return list.map((id) => ({ sha: id, html_url: "x", commit: { message: "m", author: { name: "A", date: "2026-01-01T00:00:00Z" } } }));
  };
  const route = (url) => {
    const u = new URL(url);
    const p = u.pathname;
    if (p === "/user/installations") return { installations: repos.map((r) => r.installation).filter((v, i, a) => a.indexOf(v) === i).map((id) => ({ id })) };
    let m = p.match(/^\/user\/installations\/(\d+)\/repositories$/);
    if (m) return { repositories: repos.filter((r) => r.installation === Number(m[1])).map(repoJson) };
    m = p.match(/^\/repos\/([^/]+)\/([^/]+)$/);
    if (m) return { ...repoJson({ installation: 0, owner: m[1], name: m[2] }), private: m[1].startsWith("pub") ? false : true };
    m = p.match(/^\/repos\/([^/]+)\/([^/]+)\/commits$/);
    if (m) return commitsFor(`${m[1]}/${m[2]}`, u.searchParams.get("sha"));
    m = p.match(/^\/repos\/([^/]+)\/([^/]+)\/commits\/(.+)$/);
    if (m) return commitsFor(`${m[1]}/${m[2]}`, null)[0];
    if (/\/branches$/.test(p)) return [{ name: "main" }, { name: "dev" }];
    if (/\/contents/.test(p)) return /package\.json/.test(p) ? { encoding: "base64", content: Buffer.from('{"name":"x"}').toString("base64"), type: "file" } : [{ name: "package.json", type: "file", size: 12 }];
    return { message: "Not Found" };
  };
  world.fetch = async (url, init = {}) => {
    const auth = init.headers?.Authorization ?? null;
    const bucket = auth ?? "anon";
    const limit = auth ? userLimit : anonLimit;
    world.calls.push({ url: String(url), auth: bucket, at: clock.now, conditional: Boolean(init.headers?.["If-None-Match"]) });
    const flying = (world.inFlight.get(bucket) ?? 0) + 1;
    world.inFlight.set(bucket, flying);
    world.maxInFlight = Math.max(world.maxInFlight, flying);
    try {
      await new Promise((resolve) => setTimeout(resolve, world.latencyMs));
      if (world.failWith) return world.failWith(url, init);
      const hour = Math.floor(clock.now / 3_600_000);
      if (world.windowStart.get(bucket) !== hour) { world.windowStart.set(bucket, hour); world.used.set(bucket, 0); }
      const body = JSON.stringify(route(String(url)));
      const etag = `"${crypto.createHash("sha1").update(body).digest("hex")}"`;
      const reset = String((hour + 1) * 3600);
      if (init.headers?.["If-None-Match"] === etag) {
        world.notModified += 1;
        return new Response(null, { status: 304, headers: { etag, "x-ratelimit-remaining": String(limit - world.used.get(bucket)), "x-ratelimit-reset": reset } });
      }
      if (world.used.get(bucket) >= limit) {
        world.rateLimited += 1;
        return new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset } });
      }
      world.used.set(bucket, world.used.get(bucket) + 1);
      world.billable += 1;
      return new Response(body, { status: 200, headers: { etag, "x-ratelimit-remaining": String(limit - world.used.get(bucket)), "x-ratelimit-reset": reset } });
    } finally {
      world.inFlight.set(bucket, (world.inFlight.get(bucket) ?? 1) - 1);
    }
  };
  world.reset = () => {
    Object.assign(world, { calls: [], billable: 0, rateLimited: 0, notModified: 0, maxInFlight: 0 });
    world.inFlight.clear();
  };
  world.count = (re) => world.calls.filter((call) => re.test(call.url)).length;
  return world;
}

/** github.js'i sahte Redis/DB ile yükler; Date.now ve fetch sahte olanla değiştirilir. */
export async function loadGitHub({ world, redis = createFakeRedis() } = {}) {
  globalThis.__ghStub = {
    redis,
    tx: (userId) => async () => [{
      user_id: userId, github_user_id: 1, github_login: `u-${userId}`,
      access_token: `tok-${userId}`, refresh_token: "r", access_token_expires_at: null,
    }],
  };
  Date.now = () => clock.now;
  globalThis.fetch = world.fetch;
  register(`data:text/javascript,${encodeURIComponent(hooks)}`, import.meta.url);
  const github = await import("./github.js");
  return { github, redis };
}
