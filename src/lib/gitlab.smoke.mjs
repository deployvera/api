import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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

// --- HTTP katmanı: hata eşlemesi, yeniden deneme, yenileme hatası ---
const http = await import("./gitlab-http.js");
const ok = (body = {}, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fail = (status, body = {}) => new Response(JSON.stringify(body), { status });
const run = (path, options, responses, logs = []) => {
  const calls = [];
  const queue = [...responses];
  const fetch = async (url, init) => {
    calls.push({ url, method: init.method || "GET" });
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return {
    calls, logs,
    promise: http.gitlabRequest("https://gitlab.example", path, "secret-token", options, { fetch, sleep: async () => {}, log: (l) => logs.push(l) }),
  };
};

// 404 -> 4xx sınıfı kod (yöneticiye e-posta yok), .status korunur, yeniden deneme yok
{
  const r = run("/projects/1/repository/branches", {}, [fail(404, { message: "404 Project Not Found" })]);
  const error = await r.promise.catch((e) => e);
  assert.equal(error.code, "GITLAB_REPO_FORBIDDEN");
  assert.equal(error.status, 404);
  assert.equal(r.calls.length, 1);
}
// 401 -> yeniden bağlan, 400 (istek reddi) -> 4xx
assert.equal((await run("/user", {}, [fail(401)]).promise.catch((e) => e)).code, "GITLAB_RECONNECT_REQUIRED");
assert.equal((await run("/user", {}, [fail(400)]).promise.catch((e) => e)).code, "GITLAB_REQUEST_REJECTED");
// 503 sonra 200 -> yeniden deneme başarılı
{
  const r = run("/projects/1/repository/branches", { retry: true }, [fail(503), ok([{ name: "main" }])]);
  const result = await r.promise;
  assert.deepEqual(result.payload, [{ name: "main" }]);
  assert.equal(r.calls.length, 2);
}
// ağ hatası iki kez, sonra 200
{
  const netErr = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
  const r = run("/x", { retry: true }, [netErr(), netErr(), ok({ a: 1 })]);
  assert.deepEqual((await r.promise).payload, { a: 1 });
  assert.equal(r.calls.length, 3);
}
// kalıcı 503: en çok 3 deneme, sonunda GITLAB_UNAVAILABLE (.status 503) ve güvenli günlük
{
  const r = run("/projects/1/repository/branches?ref=secret", { retry: true }, [fail(503), fail(503), fail(503), ok()]);
  const error = await r.promise.catch((e) => e);
  assert.equal(error.code, "GITLAB_UNAVAILABLE");
  assert.equal(error.status, 503);
  assert.equal(r.calls.length, 3);
  assert.equal(r.logs.length, 1);
  assert.match(r.logs[0], /GET \/projects\/1\/repository\/branches -> 503/);
  assert.doesNotMatch(r.logs[0], /secret/);
}
// POST asla yeniden denenmez
{
  const r = run("/projects/1/hooks", { method: "POST", body: "{}" }, [fail(503), ok()]);
  const error = await r.promise.catch((e) => e);
  assert.equal(error.code, "GITLAB_UNAVAILABLE");
  assert.equal(r.calls.length, 1);
  await assert.rejects(http.gitlabRequest("https://gitlab.example", "/x", "t", { method: "POST", retry: true }, { fetch: async () => ok() }), /retry yalnız GET/);
}
// yenileme belirteci 400/401 -> GITLAB_RECONNECT_REQUIRED; 5xx değişmeden kalır
{
  const revoked = new http.GitLabError("GITLAB_REQUEST_REJECTED", "invalid_grant", 400);
  assert.equal(http.refreshFailure(revoked).code, "GITLAB_RECONNECT_REQUIRED");
  assert.equal(http.refreshFailure(new http.GitLabError("GITLAB_REPO_FORBIDDEN", "x", 401)).code, "GITLAB_RECONNECT_REQUIRED");
  const upstream = new http.GitLabError("GITLAB_UNAVAILABLE", "x", 503);
  assert.equal(http.refreshFailure(upstream), upstream);
}
// yenileme 400 yanıtı parseResponse üzerinden uçtan uca
{
  const error = await http.parseResponse(fail(400, { error: "invalid_grant" })).catch((e) => http.refreshFailure(e));
  assert.equal(error.code, "GITLAB_RECONNECT_REQUIRED");
}
// kaynak: validToken yenileme hatasını eşler; HTTP katmanı 4xx kodlarını doğru sınıflar
{
  const src = await readFile(new URL("./gitlab.js", import.meta.url), "utf8");
  assert.match(src, /retry: !options\.method \|\| options\.method === "GET"/);
  assert.match(src, /throw refreshFailure\(error\)/);
  const routes = appSource;
  assert.match(routes, /"GITLAB_RECONNECT_REQUIRED"/);
}
console.log("✓ GitLab HTTP hata eşlemesi ve yeniden deneme doğrulandı");
