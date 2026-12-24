import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { inspect } from "node:util";
import express from "express";

process.env.SESSION_SECRET = "veyra-ask-smoke-secret-long-enough-for-tests";

const { issueToken, requireAuth } = await import("./session.js");
const { generateToken, AssistantTokenError } = await import("./assistant-tokens.js");
const { loadVeyraConfig, deriveUserRef } = await import("./veyra-config.js");
const { makeVeyraAskRouter, buildVeyraLimiters, parseAskInput, VEYRA_LIMITS, MAX_MESSAGE_LENGTH } = await import("./veyra-ask.js");
const { sanitizeEvent, makeSseParser, SseOverflowError, MAX_EVENT_CHARS } = await import("./veyra-sse.js");
const { makeInternalTokenProvider, INTERNAL_TOKEN_REUSE_MS } = await import("./veyra-internal-token.js");
const { makeStreamGate } = await import("./veyra-stream-gate.js");

// Gerçek sır yok: her çalıştırmada rastgele, yalnız bellekte.
const SERVICE_KEY = crypto.randomBytes(24).toString("hex");
const USER_REF_SECRET = crypto.randomBytes(24).toString("hex");
const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const ADMIN = "33333333-3333-4333-8333-333333333333";
const CONVERSATION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PROJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ctxTokens = new Set(); // üretilen tüm dahili jetonlar (günlük sızıntı denetimi için)
const sessionFor = (id, role = "user") => issueToken({ id, email: `${id.slice(0, 4)}@example.invalid`, role }).token;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(15);
  }
  assert.fail(`zaman aşımı: ${label}`);
}

// ------------------------------------------------------------------ sahte Veyra
let behavior = () => {};
const upstreamRequests = [];
const upstreamClosed = [];
const veyra = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const record = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
    upstreamRequests.push(record);
    res.on("close", () => upstreamClosed.push(record));
    behavior(req, res, record);
  });
});
await new Promise((resolve) => veyra.listen(0, "127.0.0.1", resolve));
const veyraBase = `http://127.0.0.1:${veyra.address().port}`;

const sse = (res, payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
const sseHead = (res) => res.writeHead(200, { "content-type": "text/event-stream" });
const frames = {
  normal(_req, res) {
    sseHead(res);
    res.write(": ping\n\n");
    sse(res, { type: "text_delta", text: "Merhaba ", turnId: "turn-1", secret: "leak-field" });
    sse(res, { type: "tool_start", id: "t1", name: "list_projects", projectName: "Site", internal: "leak" });
    sse(res, { type: "tool_end", id: "t1", name: "list_projects", ok: true });
    sse(res, { type: "action_proposed", action: { id: "act-1", type: "set_env_var" } });
    sse(res, { type: "action_resolved", actionId: "act-1" });
    sse(res, { type: "notice", code: "history_reset" });
    sse(res, { type: "mystery", payload: "x" });
    // Bir olayı iki TCP parçasına böl.
    const split = `data: ${JSON.stringify({ type: "text_delta", text: "dünya" })}\n\n`;
    res.write(split.slice(0, 9));
    setTimeout(() => {
      res.write(split.slice(9));
      sse(res, { type: "done", stopReason: "end_turn", turnId: "turn-1" });
      res.end();
    }, 20);
  },
  quick(_req, res) {
    sseHead(res);
    sse(res, { type: "text_delta", text: "ok" });
    sse(res, { type: "done", stopReason: "end_turn" });
    res.end();
  },
  hang(_req, res) {
    sseHead(res);
    sse(res, { type: "text_delta", text: "başlıyor" });
  },
  noDone(_req, res) {
    sseHead(res);
    sse(res, { type: "text_delta", text: "yarım" });
    res.end();
  },
  cut(_req, res) {
    sseHead(res);
    sse(res, { type: "text_delta", text: "kesildi" });
    setTimeout(() => res.destroy(), 20);
  },
  serverError(_req, res) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "internal-secret-detail postgres://u:p@db/internal" }));
  },
  envelope(status, code, headers = {}) {
    return (_req, res) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify({ success: false, error: { code, message: "internal-secret-detail postgres://u:p@db/x" } }));
    };
  },
  notSse(_req, res) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  },
  redirect(_req, res) {
    res.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" });
    res.end();
  },
  slowHeaders(_req, res) {
    setTimeout(() => { sseHead(res); res.end(); }, 1500);
  },
  oversized(_req, res) {
    sseHead(res);
    res.write(`data: ${"x".repeat(MAX_EVENT_CHARS + 10)}`);
  },
};

// ------------------------------------------------------------- sahte bağımlılıklar
function recorder() {
  const lines = [];
  const push = (level) => (...args) => lines.push(`${level}: ${args.map(String).join(" ")}`);
  return { lines, log: push("log"), warn: push("warn"), error: push("error"), info: push("info") };
}

/** lib/rate-limit.js ile aynı imza; Redis'siz. */
function memoryRateLimitFactory() {
  const configs = [];
  const factory = (config) => {
    configs.push(config);
    const hits = new Map();
    const middleware = (req, res, next) => {
      const key = String(config.keyFrom(req));
      const count = (hits.get(key) ?? 0) + 1;
      hits.set(key, count);
      middleware.calls += 1;
      if (count > config.max) {
        res.set("Retry-After", String(config.windowSeconds));
        return res.status(429).json({ status: "Too many requests", code: "RATE_LIMITED", retryAfterSeconds: config.windowSeconds });
      }
      return next();
    };
    middleware.calls = 0;
    return middleware;
  };
  return { factory, configs };
}

function fakeStore() {
  const minted = new Map(); // token -> userId
  return {
    minted,
    calls: 0,
    failWith: null,
    async createInternal(userId, ttlMinutes) {
      this.calls += 1;
      if (this.failWith) throw this.failWith;
      assert.equal(ttlMinutes, 30);
      const { token } = generateToken();
      minted.set(token, userId);
      ctxTokens.add(token);
      return { token, expiresAt: new Date(Date.now() + ttlMinutes * 60_000).toISOString() };
    },
  };
}

function buildApp({ config, store = fakeStore(), logger = recorder(), fetchImpl, timeoutMs, heartbeatMs = 60_000, gate } = {}) {
  const rate = memoryRateLimitFactory();
  const limiters = buildVeyraLimiters(rate.factory);
  const tokens = makeInternalTokenProvider({ store });
  const streamGate = gate ?? makeStreamGate({ redis: null, ttlMs: 150_000, logger });
  const effective = config ?? loadVeyraConfig({
    VEYRA_ENABLED: "true", VEYRA_URL: veyraBase, VEYRA_SERVICE_KEY: SERVICE_KEY, VEYRA_USER_REF_SECRET: USER_REF_SECRET,
  });
  const patAware = (req, res, next) => requireAuth(req, res, (error) => {
    if (!error && req.headers["x-test-pat"]) req.pat = { id: "pat-1" };
    next(error);
  });
  const app = express();
  app.use(express.json({ limit: "64kb" }));
  app.use("/api/assistant", makeVeyraAskRouter({
    config: timeoutMs ? Object.freeze({ ...effective, timeoutMs }) : effective,
    requireAuth: patAware, limiters, streamGate, tokens, logger, heartbeatMs,
    ...(fetchImpl ? { fetchImpl } : {}),
  }));
  app.use((error, _req, res, _next) => res.status(error.status ?? 500).json({ status: "parse error" }));
  return { app, store, logger, rate, limiters, tokens, config: effective };
}

async function serve(app, run) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run(base);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

const post = (base, userId, body, extra = {}) => fetch(`${base}/api/assistant/ask`, {
  method: "POST",
  headers: { "content-type": "application/json", ...(userId ? { authorization: `Bearer ${sessionFor(userId, extra.role)}` } : {}), ...(extra.headers ?? {}) },
  body: typeof body === "string" ? body : JSON.stringify(body),
  ...(extra.signal ? { signal: extra.signal } : {}),
});

function parseSse(text) {
  return text.split("\n\n").map((chunk) => chunk.trim()).filter((chunk) => chunk.startsWith("data:"))
    .map((chunk) => JSON.parse(chunk.slice(5)));
}

// ============================================================ 1) yapılandırma
{
  const off = loadVeyraConfig({});
  assert.deepEqual(JSON.parse(JSON.stringify(off)), { enabled: false, customers: false });
  assert.equal(loadVeyraConfig({ VEYRA_ENABLED: "false", VEYRA_URL: "javascript:x" }).enabled, false, "kapalıyken başka değişken doğrulanmaz");
  assert.equal(loadVeyraConfig({ VEYRA_ENABLED: "yes" }).enabled, false, "yalnız açıkça true/admin açar");

  const base = { VEYRA_ENABLED: "true", VEYRA_URL: "http://veyra.internal:8080", VEYRA_SERVICE_KEY: "k".repeat(32), VEYRA_USER_REF_SECRET: "r".repeat(32) };
  const ok = loadVeyraConfig(base);
  assert.equal(ok.customers, true, "true: müşteri ask yolu da açık");
  const adminOnly = loadVeyraConfig({ ...base, VEYRA_ENABLED: "admin" });
  assert.equal(adminOnly.enabled, true, "admin: yönetici yolu açık");
  assert.equal(adminOnly.customers, false, "admin: müşteri ask yolu kapalı");
  assert.equal(loadVeyraConfig({}).customers, false);
  assert.equal(ok.askUrl, "http://veyra.internal:8080/internal/v1/ask");
  assert.equal(loadVeyraConfig({ ...base, VEYRA_URL: "https://veyra.example.test/prefix/" }).askUrl, "https://veyra.example.test/prefix/internal/v1/ask");
  assert.equal(ok.timeoutMs, 120_000);
  assert.ok(!JSON.stringify(ok).includes("kkkk") && !inspect(ok).includes("kkkk") && !inspect(ok).includes("rrrr"), "sırlar dökülmez");

  const secretish = "s3cr3t-".repeat(6);
  const bad = [
    [{ VEYRA_URL: undefined }, /VEYRA_URL/],
    [{ VEYRA_URL: "not a url" }, /VEYRA_URL/],
    [{ VEYRA_URL: "ftp://veyra.internal" }, /VEYRA_URL/],
    [{ VEYRA_URL: "file:///etc/passwd" }, /VEYRA_URL/],
    [{ VEYRA_URL: "javascript:alert(1)" }, /VEYRA_URL/],
    [{ VEYRA_URL: "http://user:pw@veyra.internal" }, /VEYRA_URL/],
    [{ VEYRA_URL: "http://veyra.internal?x=1" }, /VEYRA_URL/],
    [{ VEYRA_URL: "http://veyra.internal#frag" }, /VEYRA_URL/],
    [{ VEYRA_SERVICE_KEY: undefined }, /VEYRA_SERVICE_KEY/],
    [{ VEYRA_SERVICE_KEY: secretish.slice(0, 31) }, /VEYRA_SERVICE_KEY/],
    [{ VEYRA_USER_REF_SECRET: undefined }, /VEYRA_USER_REF_SECRET/],
    [{ VEYRA_USER_REF_SECRET: secretish.slice(0, 31) }, /VEYRA_USER_REF_SECRET/],
  ];
  for (const [override, pattern] of bad) {
    assert.throws(() => loadVeyraConfig({ ...base, ...override }), (error) => {
      assert.match(error.message, pattern);
      assert.ok(!error.message.includes(secretish) && !error.message.includes("pw@"), "hata mesajı değeri sızdırmaz");
      return true;
    });
  }
  assert.equal(deriveUserRef("secret", USER_A), crypto.createHmac("sha256", "secret").update(USER_A).digest("hex"));
  assert.ok(!deriveUserRef("secret", USER_A).includes(USER_A));
}

// ===================================================== 2) SSE süzme / ayrıştırma
{
  assert.deepEqual(sanitizeEvent({ type: "text_delta", text: "a", turnId: "x", extra: 1 }), { type: "text_delta", text: "a" });
  assert.equal(sanitizeEvent({ type: "text", text: "b" }), null, "eşleme yok: yalnız Veyra'nın kendi adları geçer");
  assert.equal(sanitizeEvent({ type: "text_delta", text: "" }), null);
  assert.equal(sanitizeEvent({ type: "text_delta", text: 5 }), null);
  assert.equal(sanitizeEvent({ type: "text_delta", text: "x".repeat(20_000) }).text.length, 8000);
  assert.deepEqual(sanitizeEvent({ type: "tool_start", id: "t1", name: "list_projects", projectName: "Site\u0000\u202e", z: 1 }),
    { type: "tool_start", id: "t1", name: "list_projects", projectName: "Site" });
  assert.deepEqual(sanitizeEvent({ type: "tool_start", id: "t1", name: "x" }), { type: "tool_start", id: "t1", name: "x" });
  assert.deepEqual(sanitizeEvent({ type: "tool_end", id: "t1", name: "x", ok: false, extra: 1 }), { type: "tool_end", id: "t1", name: "x", ok: false });
  assert.equal(sanitizeEvent({ type: "tool_end", id: "t1", name: "x" }), null, "ok zorunlu");
  assert.equal(sanitizeEvent({ type: "tool_status", name: "x", status: "running" }), null, "eski/sözleşme dışı ad düşer");
  assert.equal(sanitizeEvent({ type: "tool_start", id: "t1", name: "../etc" }), null);
  assert.equal(sanitizeEvent({ type: "tool_start", name: "x" }), null, "id zorunlu");
  assert.deepEqual(sanitizeEvent({ type: "notice", code: "history_reset", extra: 1 }), { type: "notice", code: "history_reset" });
  assert.equal(sanitizeEvent({ type: "notice", code: "<b>" }), null);
  assert.deepEqual(sanitizeEvent({ type: "error", code: "llm_unavailable", detail: "x" }), { type: "error", code: "llm_unavailable" });
  assert.deepEqual(sanitizeEvent({ type: "error", code: "<script>" }), { type: "error", code: "internal" });
  assert.deepEqual(sanitizeEvent({ type: "done", stopReason: "end_turn", turnId: "t" }), { type: "done", stopReason: "end_turn" });
  assert.deepEqual(sanitizeEvent({ type: "done" }), { type: "done", stopReason: "end_turn" });
  for (const type of ["action_proposed", "action_resolved", "action_x", "ping", "constructor", "__proto__"]) {
    assert.equal(sanitizeEvent({ type, action: {} }), null, type);
  }
  for (const junk of [null, undefined, 3, "x", [], { type: 5 }, {}]) assert.equal(sanitizeEvent(junk), null);

  // Dağıtım önerisi: yalnız kart için gerekenler, yeniden kurulmuş hâliyle geçer; kusurlu tek alan olayı düşürür.
  const P1 = "11111111-2222-4333-8444-555555555555";
  const P2 = "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE";
  const ACT = "0f0e0d0c-0b0a-4908-8706-050403020100";
  const proposal = (patch = {}) => ({ type: "action_proposed", turnId: "t", action: {
    id: ACT, kind: "deploy", projects: [{ id: P1, name: "atlas-api", extra: 1 }, { id: P2, name: "web\u202e" }],
    reason: "Canlı sürüm dalın 3 commit gerisinde.\u0000", expiresAt: "2026-12-01T12:10:00Z", status: "pending", userId: "x", ...patch,
  } });
  assert.deepEqual(sanitizeEvent(proposal()), { type: "action_proposed", action: {
    id: ACT, kind: "deploy", projects: [{ id: P1, name: "atlas-api" }, { id: P2.toLowerCase(), name: "web" }],
    reason: "Canlı sürüm dalın 3 commit gerisinde.", expiresAt: "2026-12-01T12:10:00.000Z",
  } });
  const many = Array.from({ length: 11 }, (_, i) => ({ id: `11111111-2222-4333-8444-${String(i).padStart(12, "0")}`, name: `p${i}` }));
  for (const [label, patch] of [
    ["bilinmeyen tür", { kind: "delete" }], ["tür yok", { kind: undefined }], ["kimlik uuid değil", { id: "act_1" }],
    ["proje yok", { projects: [] }], ["10'dan fazla proje", { projects: many }], ["proje kimliği uuid değil", { projects: [{ id: "../x", name: "a" }] }],
    ["proje adı boş", { projects: [{ id: P1, name: "\u0000 " }] }], ["yinelenen proje", { projects: [{ id: P1, name: "a" }, { id: P1.toUpperCase(), name: "b" }] }],
    ["süre yok", { expiresAt: "yarın" }], ["projeler dizi değil", { projects: { id: P1, name: "a" } }],
  ]) assert.equal(sanitizeEvent(proposal(patch)), null, label);
  assert.equal(sanitizeEvent(proposal({ reason: "x".repeat(1000) })).action.reason.length, 300);

  const seen = [];
  const parser = makeSseParser((value) => seen.push(value));
  const payload = ": ping\r\n\r\nevent: x\r\nid: 4\r\ndata: {\"a\":1}\r\n\r\ndata: {\"b\"\n:inline comment\ndata: :2}\n\ndata: not-json\n\n";
  for (const char of payload) parser.push(char); // bayt bayt: CRLF ve olay sınırları parça ortasına düşer
  assert.deepEqual(seen, [{ a: 1 }, { b: 2 }], "yorum/ping/geçersiz JSON atlanır, çok satırlı data birleşir");
  const overflow = makeSseParser(() => {});
  assert.throws(() => overflow.push(`data: ${"x".repeat(MAX_EVENT_CHARS + 1)}`), SseOverflowError);
}

// ===================================================== 3) jeton sağlayıcısı ve kilit
{
  let clock = 1_000_000;
  const store = fakeStore();
  const provider = makeInternalTokenProvider({ store, now: () => clock });
  const first = await provider.get(USER_A);
  assert.equal(await provider.get(USER_A), first, "önbellek: aynı kullanıcıya aynı jeton");
  assert.equal(store.calls, 1);
  const other = await provider.get(USER_B);
  assert.notEqual(other, first, "kullanıcıya özel");
  assert.equal(store.minted.get(first), USER_A);
  assert.equal(store.minted.get(other), USER_B);
  clock += INTERNAL_TOKEN_REUSE_MS + 1;
  const refreshed = await provider.get(USER_A);
  assert.notEqual(refreshed, first, "önbellek süresi dolunca yenilenir");

  const slow = fakeStore();
  const original = slow.createInternal.bind(slow);
  slow.createInternal = async (...args) => { await sleep(20); return original(...args); };
  const dedupe = makeInternalTokenProvider({ store: slow });
  const [t1, t2] = await Promise.all([dedupe.get(USER_A), dedupe.get(USER_A)]);
  assert.equal(t1, t2);
  assert.equal(slow.calls, 1, "eşzamanlı istekler tek üretimi paylaşır");

  const failing = fakeStore();
  failing.failWith = new Error("db down");
  const retry = makeInternalTokenProvider({ store: failing });
  await assert.rejects(retry.get(USER_A));
  failing.failWith = null;
  assert.match(await retry.get(USER_A), /^dvra_/, "hata önbelleğe yazılmaz");

  const bounded = makeInternalTokenProvider({ store: fakeStore(), cacheLimit: 3 });
  for (const n of [1, 2, 3, 4, 5]) await bounded.get(`u${n}`);
  assert.ok(bounded.size <= 3, "önbellek sınırlı");
}
{
  // Süreç içi kilit
  const gate = makeStreamGate({ redis: null, ttlMs: 1000 });
  const held = await gate.acquire(USER_A);
  assert.ok(held);
  assert.equal(await gate.acquire(USER_A), null, "aynı kullanıcı ikinci akış açamaz");
  assert.ok(await gate.acquire(USER_B), "başka kullanıcı etkilenmez");
  await held.release();
  assert.ok(await gate.acquire(USER_A), "bırakılınca yeniden alınabilir");

  // Kopyalar arası (paylaşılan sahte Redis)
  const store = new Map();
  const redis = {
    async set(key, value, options) { if (options?.NX && store.has(key)) return null; store.set(key, value); return "OK"; },
    async eval(_script, { keys, arguments: args }) { if (store.get(keys[0]) === args[0]) { if (args.length === 1) store.delete(keys[0]); return 1; } return 0; },
  };
  const replicaOne = makeStreamGate({ redis, ttlMs: 60_000 });
  const replicaTwo = makeStreamGate({ redis, ttlMs: 60_000 });
  const remote = await replicaOne.acquire(USER_A);
  assert.ok(remote);
  assert.equal(await replicaTwo.acquire(USER_A), null, "başka kopyada tutulan akış sayılır");
  await remote.release();
  const again = await replicaTwo.acquire(USER_A);
  assert.ok(again, "kilit bırakılınca diğer kopya alabilir");
  await again.release();

  const noisy = recorder();
  const broken = makeStreamGate({ redis: { set: async () => { throw new Error("ECONNREFUSED redis://:pw@x"); }, eval: async () => 0 }, ttlMs: 1000, logger: noisy });
  const fallback = await broken.acquire(USER_A);
  assert.ok(fallback, "Redis yoksa süreç içi yedek");
  assert.equal(await broken.acquire(USER_A), null, "yedek de tek akışı zorlar");
  assert.ok(!noisy.lines.join("\n").includes("pw@"), "Redis hata metni loglanmaz");
}

// ===================================================== 4) gövde doğrulaması (birim)
{
  assert.deepEqual(parseAskInput({ message: "merhaba" }), { message: "merhaba" });
  assert.deepEqual(
    parseAskInput({ message: "x".repeat(MAX_MESSAGE_LENGTH), conversationId: CONVERSATION.toUpperCase(), locale: "zh", focusProjectId: PROJECT }),
    { message: "x".repeat(MAX_MESSAGE_LENGTH), conversationId: CONVERSATION, locale: "zh", focusProjectId: PROJECT },
  );
  const invalid = [
    undefined, null, "metin", 5, [], {}, { message: "" }, { message: "   " }, { message: 5 }, { message: "x".repeat(MAX_MESSAGE_LENGTH + 1) },
    { message: "a\u0000b" }, { message: "a", extra: true }, { message: "a", userId: USER_B }, { message: "a", role: "admin" },
    { message: "a", conversationId: "not-a-uuid" }, { message: "a", conversationId: 7 }, { message: "a", locale: "es" }, { message: "a", locale: "TR" },
    { message: "a", focusProjectId: "../x" }, { message: "a", focusProjectId: 3 },
    JSON.parse('{"message":"a","__proto__":{"x":1}}'),
  ];
  for (const body of invalid) assert.equal(parseAskInput(body), null, JSON.stringify(body));
  assert.deepEqual(parseAskInput({ message: "satır\nsonu\tve sekme" }), { message: "satır\nsonu\tve sekme" });
}

const allLoggers = [];
const secretsSeen = () => [SERVICE_KEY, USER_REF_SECRET];

// ===================================================== 5) KAPALIYKEN hiçbir iş yapılmaz
{
  let fetched = 0;
  const upstreamBefore = upstreamRequests.length;
  const ctx = buildApp({ config: loadVeyraConfig({}), fetchImpl: async () => { fetched += 1; throw new Error("ağ çağrısı olmamalı"); } });
  let gateCalls = 0;
  const gate = { acquire: async () => { gateCalls += 1; return null; } };
  const closed = buildApp({ config: loadVeyraConfig({}), store: ctx.store, logger: ctx.logger, gate, fetchImpl: async () => { fetched += 1; throw new Error("x"); } });
  await serve(closed.app, async (base) => {
    for (const userId of [null, USER_A, ADMIN]) {
      const response = await post(base, userId, { message: "merhaba" }, { role: userId === ADMIN ? "admin" : undefined });
      assert.equal(response.status, 503, "oturumsuz bile 503: kimlik/jeton/ağ işi yok");
      assert.deepEqual(await response.json(), { error: "veyra_disabled" });
    }
    const invalidBody = await post(base, USER_A, { bogus: true });
    assert.equal(invalidBody.status, 503, "doğrulama bile çalışmaz");
    const status = await fetch(`${base}/api/assistant/status`, { headers: { authorization: `Bearer ${sessionFor(USER_A)}` } });
    assert.deepEqual([status.status, await status.json()], [200, { enabled: false }]);
    const anonymous = await fetch(`${base}/api/assistant/status`);
    assert.equal(anonymous.status, 401);
  });
  assert.equal(closed.store.calls, 0, "jeton üretilmedi");
  assert.equal(fetched, 0, "Veyra'ya ağ çağrısı yok");
  assert.equal(gateCalls, 0);
  assert.equal(upstreamRequests.length, upstreamBefore);
  assert.equal(closed.rate.configs.length, 3);
  assert.ok(closed.limiters.minute.calls === 0 && closed.limiters.day.calls === 0, "hız sınırı bile sayılmadı");
  allLoggers.push(closed.logger);
}

// ===================================================== 5b) "admin" kipi: yönetici yolu açık, müşteri ask/status kapalı
{
  let fetched = 0;
  const adminMode = loadVeyraConfig({ VEYRA_ENABLED: "admin", VEYRA_URL: "http://127.0.0.1:1", VEYRA_SERVICE_KEY: SERVICE_KEY, VEYRA_USER_REF_SECRET: USER_REF_SECRET });
  const ctx = buildApp({ config: adminMode, fetchImpl: async () => { fetched += 1; throw new Error("ağ çağrısı olmamalı"); } });
  await serve(ctx.app, async (base) => {
    const response = await post(base, USER_A, { message: "merhaba" });
    assert.deepEqual([response.status, await response.json()], [503, { error: "veyra_disabled" }]);
    const status = await fetch(`${base}/api/assistant/status`, { headers: { authorization: `Bearer ${sessionFor(USER_A)}` } });
    assert.deepEqual([status.status, await status.json()], [200, { enabled: false }]);
  });
  assert.equal(ctx.store.calls, 0, "admin kipinde müşteri jetonu üretilmez");
  assert.equal(fetched, 0);
  allLoggers.push(ctx.logger);
}

// ===================================================== 6) kimlik / rol / doğrulama (açıkken)
{
  const ctx = buildApp();
  await serve(ctx.app, async (base) => {
    const before = upstreamRequests.length;
    const anonymous = await post(base, null, { message: "a" });
    assert.equal(anonymous.status, 401);
    const assistantToken = await fetch(`${base}/api/assistant/ask`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${generateToken().token}` }, body: JSON.stringify({ message: "a" }),
    });
    assert.equal(assistantToken.status, 401, "dvra_ jetonu oturum yerine geçmez");
    const garbage = await fetch(`${base}/api/assistant/ask`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer not.a.jwt" }, body: "{}" });
    assert.equal(garbage.status, 401);

    const admin = await post(base, ADMIN, { message: "a" }, { role: "admin" });
    assert.equal(admin.status, 403);
    assert.deepEqual(await admin.json(), { error: "forbidden" });
    const adminStatus = await fetch(`${base}/api/assistant/status`, { headers: { authorization: `Bearer ${sessionFor(ADMIN, "admin")}` } });
    assert.equal(adminStatus.status, 403);

    const pat = await post(base, USER_A, { message: "a" }, { headers: { "x-test-pat": "1" } });
    assert.equal(pat.status, 403, "erişim anahtarı (PAT) ile Veyra'ya erişilmez");

    assert.equal(ctx.store.calls, 0, "yetkisiz isteklerde jeton üretilmez");
    assert.equal(upstreamRequests.length, before, "yetkisiz isteklerde Veyra çağrılmaz");

    const status = await fetch(`${base}/api/assistant/status`, { headers: { authorization: `Bearer ${sessionFor(USER_A)}` } });
    assert.deepEqual([status.status, await status.json()], [200, { enabled: true }]);

    const rejected = [
      "", "{}", "[]", "null", "{not json", JSON.stringify({ message: "" }), JSON.stringify({ message: "x".repeat(2001) }),
      JSON.stringify({ message: "a", userId: USER_B }), JSON.stringify({ message: "a", locale: "es" }),
      JSON.stringify({ message: "a", conversationId: "1" }), JSON.stringify({ message: "a", focusProjectId: "x" }),
    ];
    for (const body of rejected) {
      const response = await post(base, USER_A, body);
      assert.ok([400].includes(response.status), `${body.slice(0, 40)} -> ${response.status}`);
    }
    const noBody = await fetch(`${base}/api/assistant/ask`, { method: "POST", headers: { authorization: `Bearer ${sessionFor(USER_A)}` } });
    assert.equal(noBody.status, 400);
    assert.equal(ctx.store.calls, 0, "geçersiz gövdede jeton üretilmez");
    assert.equal(upstreamRequests.length, before, "geçersiz gövdede Veyra çağrılmaz");
    assert.deepEqual(await (await post(base, USER_A, { message: "" })).json(), { error: "invalid_request" });
  });
  allLoggers.push(ctx.logger);
}

// ===================================================== 7) mutlu yol, süzme, kimlik başlıkları
{
  const ctx = buildApp();
  behavior = frames.normal;
  await serve(ctx.app, async (base) => {
    upstreamRequests.length = 0;
    const response = await post(base, USER_A, { message: "Sitem neden açılmıyor?", conversationId: CONVERSATION, locale: "tr", focusProjectId: PROJECT });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-accel-buffering"), "no");
    const raw = await response.text();
    const events = parseSse(raw);
    assert.deepEqual(events, [
      { type: "text_delta", text: "Merhaba " },
      { type: "tool_start", id: "t1", name: "list_projects", projectName: "Site" },
      { type: "tool_end", id: "t1", name: "list_projects", ok: true },
      { type: "notice", code: "history_reset" },
      { type: "text_delta", text: "dünya" },
      { type: "done", stopReason: "end_turn" },
    ]);
    for (const leak of ["action_", "turnId", "turn-1", "leak", "mystery"]) assert.ok(!raw.includes(leak), `süzülmeli: ${leak}`);

    assert.equal(upstreamRequests.length, 1);
    const [upstream] = upstreamRequests;
    assert.equal(upstream.method, "POST");
    assert.equal(upstream.url, "/internal/v1/ask");
    assert.equal(upstream.headers.authorization, `Bearer ${SERVICE_KEY}`);
    assert.equal(upstream.headers["x-veyra-user-ref"], deriveUserRef(USER_REF_SECRET, USER_A));
    const token = upstream.headers["x-veyra-assistant-token"];
    assert.match(token, /^dvra_[A-Za-z0-9_-]{43}$/);
    assert.equal(ctx.store.minted.get(token), USER_A, "jeton O kullanıcı için üretildi");
    assert.deepEqual(JSON.parse(upstream.body), { message: "Sitem neden açılmıyor?", conversationId: CONVERSATION, locale: "tr", focusProjectId: PROJECT });
    assert.ok(!upstream.body.includes(USER_A) && !JSON.stringify(upstream.headers).includes(USER_A), "ham kullanıcı kimliği Veyra'ya gitmez");
    assert.ok(!JSON.stringify(upstream.headers).includes("x-forwarded") && !upstream.headers.cookie, "istemci başlıkları aktarılmaz");

    // Kullanıcı A'nın jetonu B'ye gitmez; A'nınki yeniden kullanılır.
    upstreamRequests.length = 0;
    behavior = frames.quick;
    await (await post(base, USER_B, { message: "b" })).text();
    await (await post(base, USER_A, { message: "a2" })).text();
    const [forB, forA] = upstreamRequests;
    const tokenB = forB.headers["x-veyra-assistant-token"];
    assert.equal(ctx.store.minted.get(tokenB), USER_B);
    assert.equal(forB.headers["x-veyra-user-ref"], deriveUserRef(USER_REF_SECRET, USER_B));
    assert.notEqual(tokenB, token, "kullanıcı A'nın jetonu B'ye gitmedi");
    assert.equal(forA.headers["x-veyra-assistant-token"], token, "A'nın jetonu önbellekten yeniden kullanıldı");
    assert.equal(forA.headers["x-veyra-user-ref"], deriveUserRef(USER_REF_SECRET, USER_A));
    assert.equal(ctx.store.calls, 2, "kullanıcı başına bir jeton");
    for (const request of upstreamRequests) assert.ok(!request.body.includes(USER_A) && !request.body.includes(USER_B), "gövdede ham kullanıcı kimliği yok");
  });
  allLoggers.push(ctx.logger);
}

// ===================================================== 8) hız sınırı + eşzamanlı akış
{
  const ctx = buildApp();
  assert.deepEqual(
    ctx.rate.configs.map(({ name, max, windowSeconds }) => [name, max, windowSeconds]),
    [["veyra-ask-minute", 12, 60], ["veyra-ask-day", 300, 86_400], ["veyra-status", 60, 60]],
  );
  assert.deepEqual([VEYRA_LIMITS.perMinute, VEYRA_LIMITS.perDay], [12, 300]);
  assert.ok(ctx.rate.configs.every((config) => config.keyFrom({ user: { id: USER_A }, ip: "9.9.9.9" }) === USER_A), "kullanıcı başına anahtar");

  behavior = frames.quick;
  await serve(ctx.app, async (base) => {
    for (let i = 0; i < 12; i += 1) {
      const response = await post(base, USER_A, { message: `m${i}` });
      assert.equal(response.status, 200, `istek ${i + 1}`);
      await response.text();
    }
    const limited = await post(base, USER_A, { message: "13" });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) >= 1, "Retry-After var");
    const other = await post(base, USER_B, { message: "b" });
    assert.equal(other.status, 200, "başka kullanıcı etkilenmez");
    await other.text();
  });

  // Günlük sınır: 300'lük pencere aynı sınırlayıcı mantığıyla (yukarıdaki 12'lik dakikalık sınır kanıtlandı).
  const dayLimiter = ctx.rate.configs.find((config) => config.name === "veyra-ask-day");
  assert.equal(dayLimiter.max, 300);
  assert.equal(ctx.limiters.day.calls, 13, "günlük sayaç dakikalık sınırı geçen her isteği sayar (A: 12, B: 1)");
  allLoggers.push(ctx.logger);

  // Aynı anda 1 açık akış
  const concurrent = buildApp();
  behavior = frames.hang;
  await serve(concurrent.app, async (base) => {
    upstreamClosed.length = 0;
    const abort = new AbortController();
    const first = await post(base, USER_A, { message: "uzun" }, { signal: abort.signal });
    assert.equal(first.status, 200);
    const reader = first.body.getReader();
    await reader.read(); // ilk olay geldi, akış açık

    const second = await post(base, USER_A, { message: "ikinci" });
    assert.equal(second.status, 429, "ikinci eşzamanlı akış reddedilir");
    assert.ok(Number(second.headers.get("retry-after")) >= 1);
    assert.deepEqual(await second.json(), { status: "Too many requests", code: "RATE_LIMITED", retryAfterSeconds: Number(second.headers.get("retry-after")) }, "mevcut 429 gövdesiyle aynı");
    const otherUser = await post(base, USER_B, { message: "paralel" });
    assert.equal(otherUser.status, 200, "başka kullanıcı paralel akabilir");
    await otherUser.body.cancel();

    // İstemci kopar -> upstream iptal edilir ve kilit bırakılır.
    const hungBefore = upstreamClosed.length;
    abort.abort();
    await reader.cancel().catch(() => {});
    await until(() => upstreamClosed.length > hungBefore, "upstream bağlantısı kapanmalı");
    behavior = frames.quick;
    await until(async () => {
      const retry = await post(base, USER_A, { message: "yeniden" });
      await retry.text();
      return retry.status === 200;
    }, "kilit bırakılmalı");
  });
  allLoggers.push(concurrent.logger);
}

// ===================================================== 9) upstream hataları ve sızıntı
{
  const ctx = buildApp();
  await serve(ctx.app, async (base) => {
    const expect502 = async (label, setup, extra) => {
      behavior = setup;
      const response = await post(base, label.length % 2 ? USER_A : USER_B, { message: "merhaba gizli-mesaj" }, extra);
      const text = await response.text();
      assert.equal(response.status, 502, label);
      assert.deepEqual(JSON.parse(text), { error: "veyra_unavailable" }, label);
      for (const secret of [...secretsSeen(), "internal-secret-detail", "postgres://", "gizli-mesaj", "dvra_"]) assert.ok(!text.includes(secret), `${label}: ${secret} sızmamalı`);
    };
    await expect502("upstream 500", frames.serverError);
    await expect502("json yanıt", frames.notSse);
    await expect502("yönlendirme", frames.redirect);
  });
  // Zaman aşımı penceresi kısa yapılandırma ile; erişilemeyen adres de 502.
  const quick = buildApp({ timeoutMs: 300 });
  await serve(quick.app, async (base) => {
    behavior = frames.slowHeaders;
    const timedOut = await post(base, USER_A, { message: "a" });
    assert.equal(timedOut.status, 502);
  });
  const dead = buildApp({ config: loadVeyraConfig({ VEYRA_ENABLED: "true", VEYRA_URL: "http://127.0.0.1:1", VEYRA_SERVICE_KEY: SERVICE_KEY, VEYRA_USER_REF_SECRET: USER_REF_SECRET }) });
  await serve(dead.app, async (base) => {
    const unreachable = await post(base, USER_A, { message: "a" });
    assert.equal(unreachable.status, 502);
    assert.deepEqual(await unreachable.json(), { error: "veyra_unavailable" });
  });

  // Jeton üretilemezse: ayrıntı yok.
  const brokenStore = fakeStore();
  brokenStore.failWith = new Error("password authentication failed for user hosting_app host=10.0.0.5");
  const tokenFail = buildApp({ store: brokenStore });
  await serve(tokenFail.app, async (base) => {
    const before = upstreamRequests.length;
    const response = await post(base, USER_A, { message: "a" });
    const text = await response.text();
    assert.equal(response.status, 502);
    assert.deepEqual(JSON.parse(text), { error: "veyra_unavailable" });
    assert.ok(!text.includes("password") && !text.includes("10.0.0.5"));
    assert.equal(upstreamRequests.length, before, "jeton yoksa Veyra çağrılmaz");
  });
  const inactive = fakeStore();
  inactive.failWith = new AssistantTokenError("ASSISTANT_TOKEN_ACCOUNT_INACTIVE");
  const inactiveApp = buildApp({ store: inactive });
  await serve(inactiveApp.app, async (base) => {
    const response = await post(base, USER_A, { message: "a" });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "forbidden" });
  });
  allLoggers.push(ctx.logger, quick.logger, dead.logger, tokenFail.logger, inactiveApp.logger);
}

// ===================================================== 9b) Veyra hata zarfı eşlemesi
{
  const ctx = buildApp();
  await serve(ctx.app, async (base) => {
    const expectMapped = async (label, setup, status, error, retryAfter) => {
      behavior = setup;
      const response = await post(base, USER_A, { message: "gizli-mesaj" });
      const text = await response.text();
      assert.equal(response.status, status, label);
      if (retryAfter) {
        assert.deepEqual(JSON.parse(text), { status: "Too many requests", code: "RATE_LIMITED", retryAfterSeconds: Number(retryAfter) }, label);
        assert.equal(response.headers.get("retry-after"), retryAfter, label);
      } else assert.deepEqual(JSON.parse(text), { error }, label);
      for (const secret of [...secretsSeen(), "internal-secret-detail", "postgres://", "token_rejected", "too_many_conversations"]) assert.ok(!text.includes(secret), `${label}: ${secret}`);
    };
    await expectMapped("401 servis anahtarı = bizim yapılandırma hatamız", frames.envelope(401, "unauthorized"), 502, "veyra_unavailable");
    await expectMapped("409 eşzamanlı tur", frames.envelope(409, "conversation_busy"), 409, "conversation_busy");
    await expectMapped("429 çok konuşma", frames.envelope(429, "too_many_conversations", { "retry-after": "17" }), 429, "rate_limited", "17");
    await expectMapped("429 Retry-After yok", frames.envelope(429, "rate_limited"), 429, "rate_limited", "30");
    await expectMapped("429 saçma Retry-After", frames.envelope(429, "rate_limited", { "retry-after": "99999999" }), 429, "rate_limited", "3600");
    await expectMapped("502 platform", frames.envelope(502, "platform_unavailable"), 502, "veyra_unavailable");
    await expectMapped("403 başka kod", frames.envelope(403, "forbidden"), 502, "veyra_unavailable");

    // 403 token_rejected: dahili jeton yenilenip BİR kez yeniden denenir.
    upstreamRequests.length = 0;
    const mintedBefore = ctx.store.calls;
    let attempts = 0;
    behavior = (req, res, record) => (++attempts === 1 ? frames.envelope(403, "token_rejected")(req, res, record) : frames.quick(req, res, record));
    const retried = await post(base, USER_B, { message: "tekrar" });
    assert.equal(retried.status, 200, "ikinci deneme başarılı");
    assert.deepEqual(parseSse(await retried.text()).at(-1), { type: "done", stopReason: "end_turn" });
    assert.equal(upstreamRequests.length, 2);
    const [first, second] = upstreamRequests.map((request) => request.headers["x-veyra-assistant-token"]);
    assert.notEqual(first, second, "yeniden denemede yeni jeton");
    assert.equal(ctx.store.minted.get(second), USER_B);
    assert.equal(ctx.store.calls, mintedBefore + 2);

    upstreamRequests.length = 0;
    behavior = frames.envelope(403, "token_rejected");
    const persistent = await post(base, USER_B, { message: "tekrar" });
    assert.equal(persistent.status, 502, "ikinci ret: 502");
    assert.deepEqual(await persistent.json(), { error: "veyra_unavailable" });
    assert.equal(upstreamRequests.length, 2, "yalnız BİR yeniden deneme");
  });
  allLoggers.push(ctx.logger);
}

// ===================================================== 10) akış ortasında hata/kesinti/zaman aşımı/taşma
{
  const ctx = buildApp({ heartbeatMs: 40 });
  await serve(ctx.app, async (base) => {
    const finalEvents = async (setup, userId) => {
      behavior = setup;
      const response = await post(base, userId, { message: "a" });
      assert.equal(response.status, 200);
      return { events: parseSse(await response.text()) };
    };
    const noDone = await finalEvents(frames.noDone, USER_A);
    assert.deepEqual(noDone.events.slice(-2), [{ type: "error", code: "veyra_unavailable" }, { type: "done", stopReason: "error" }], "done olmadan biten akış kapatılır");
    const cut = await finalEvents(frames.cut, USER_A);
    assert.deepEqual(cut.events.slice(-2), [{ type: "error", code: "veyra_unavailable" }, { type: "done", stopReason: "error" }], "kopan upstream");
    const big = await finalEvents(frames.oversized, USER_A);
    assert.deepEqual(big.events.slice(-2), [{ type: "error", code: "internal" }, { type: "done", stopReason: "error" }], "aşırı büyük olay");

    // Kalp atışı: boşta akış yorum satırı alır (olay sayılmaz).
    behavior = (_req, res) => { sseHead(res); res.flushHeaders(); setTimeout(() => { sse(res, { type: "done" }); res.end(); }, 200); };
    const beat = await post(base, USER_B, { message: "a" });
    const beatText = await beat.text();
    assert.ok(beatText.includes(": ping\n\n"), "kalp atışı gönderildi");
    assert.deepEqual(parseSse(beatText), [{ type: "done", stopReason: "end_turn" }]);
  });
  const timed = buildApp({ timeoutMs: 250 });
  await serve(timed.app, async (base) => {
    behavior = frames.hang;
    const response = await post(base, USER_A, { message: "a" });
    assert.equal(response.status, 200);
    const events = parseSse(await response.text());
    assert.deepEqual(events.slice(-2), [{ type: "error", code: "veyra_unavailable" }, { type: "done", stopReason: "error" }], "akış 120 sn sınırında (burada kısaltılmış) kapanır");
  });
  allLoggers.push(ctx.logger, timed.logger);
}

// ===================================================== 11) sızıntı: günlükler
{
  const everything = allLoggers.flatMap((logger) => logger.lines).join("\n");
  assert.ok(everything.includes("[veyra] ask ref="), "yalnız durum/süre/kullanıcı-ref loglanır");
  for (const secret of [SERVICE_KEY, USER_REF_SECRET, "dvra_", "gizli-mesaj", "Sitem neden", "internal-secret-detail", "postgres://", "10.0.0.5", USER_A, USER_B, "Bearer "]) {
    assert.ok(!everything.includes(secret), `günlükte olmamalı: ${secret.slice(0, 12)}`);
  }
  for (const token of ctxTokens) assert.ok(!everything.includes(token), "üretilen jeton günlükte yok");
}

// ===================================================== 12) kablolama ve migration (statik)
{
  const { readFile } = await import("node:fs/promises");
  const index = appSource;
  assert.match(index, /const veyraConfig = loadVeyraConfig\(\);/, "yapılandırma açılışta yüklenir");
  assert.match(index, /router\.use\("\/assistant", makeVeyraAskRouter\(\{[\s\S]*?requireAuth,/, "oturum ara katmanıyla bağlanır");
  assert.match(index, /scheduleVeyraInternalTokenPurge\(\);/);
  const source = await readFile(new URL("./veyra-ask.js", import.meta.url), "utf8");
  assert.ok(!/console\.(log|warn|error|info)\(/.test(source), "doğrudan console yok; enjekte edilen logger");
  const call = source.match(/fetchImpl\(config\.askUrl, \{[\s\S]*?\n          \}\) \};/)?.[0];
  assert.ok(call, "Veyra çağrısı yalnız yapılandırmadaki sabit adrese gider");
  assert.deepEqual([...call.matchAll(/req\.[A-Za-z]+/g)].map((match) => match[0]), ["req.veyraInput"], "çağrıya istemciden yalnız doğrulanmış gövde girer (başlık/URL yok)");
}

veyra.closeAllConnections?.();
await new Promise((resolve) => veyra.close(resolve));
console.log("veyra-ask smoke: disabled=no work, auth/admin/validation, rate+stream limits, per-user tokens, event filtering, upstream abort and no-leak verified");
