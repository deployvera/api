import assert from "node:assert/strict";
import { scrubString, scrubQueryString, scrubUrl, scrubHeaders, scrubValue, scrubEvent, scrubBreadcrumb, FILTERED } from "./scrub.js";

const env = { SECRET_THING: "s3cr3t-value-ENV-123", PORT: "8000", NODE_ENV: "production", DATABASE_URL: "postgres://app:hunter2pass@db:5432/x" };

// Dizeler
assert.equal(scrubString("kullanici ali.veli@example.com girdi", { env }), "kullanici [email] girdi");
assert.match(scrubString("tel +90 532 123 45 67 ve 0532 123 45 67", { env }), /^tel \[phone\] ve \[phone\]$/);
assert.equal(scrubString("sayi 1733600000000 uuid 4a3b2c1d-1111-2222-3333-444455556666", { env }), "sayi 1733600000000 uuid 4a3b2c1d-1111-2222-3333-444455556666");
assert.equal(scrubString("Authorization: Bearer abc.def.ghi123456", { env }).includes("abc.def"), false);
assert.equal(scrubString("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig_abc12345", { env }), "jwt [jwt]");
assert.equal(scrubString("anahtar dvp_AbCdEf0123456789xyz", { env }), "anahtar [token]");
assert.equal(scrubString("password=hunter2 ve token: abcdef", { env }), `password=${FILTERED} ve token: ${FILTERED}`);
assert.equal(scrubString("env s3cr3t-value-ENV-123 geçti", { env }), "env [env] geçti");
assert.equal(scrubString("bağlantı postgres://app:hunter2pass@db:5432/x", { env }).includes("hunter2pass"), false);
assert.equal(scrubString("hex " + "a1".repeat(24), { env }), "hex [token]");
assert.equal(scrubString("kısa PORT 8000 production", { env }), "kısa PORT 8000 production");

// Sorgu / URL
assert.equal(scrubQueryString("?token=abc&page=2&code=123456&key=zzz&email=a@b.co"), `?token=${FILTERED}&page=2&code=${FILTERED}&key=${FILTERED}&email=[email]`);
assert.equal(scrubUrl("https://x.test/api/reset?token=SECRETVAL#frag"), `https://x.test/api/reset?token=${FILTERED}`);

// Başlıklar
const headers = scrubHeaders({ Cookie: "sid=1", authorization: "Bearer x", "Set-Cookie": "a=b", "x-api-key": "k", "X-Forwarded-For": "1.2.3.4", "user-agent": "curl/8", "x-custom-token": "t" });
assert.deepEqual(Object.keys(headers), ["user-agent"]);

// Derin nesne
const deep = scrubValue({ password: "p", nested: { otp_code: "123456", params: ["a@b.co", "x"], note: "mail a@b.co", code: "ECONNREFUSED" }, list: [{ apiKey: "k" }] });
assert.equal(deep.password, FILTERED);
assert.equal(deep.nested.otp_code, FILTERED);
assert.equal(deep.nested.params, FILTERED);
assert.equal(deep.nested.note, "mail [email]");
assert.equal(deep.nested.code, "ECONNREFUSED");
assert.equal(deep.list[0].apiKey, FILTERED);
const circular = { a: 1 }; circular.self = circular;
assert.doesNotThrow(() => scrubValue(circular));

// Olay
process.env.SECRET_THING = "s3cr3t-value-ENV-123";
const event = scrubEvent({
  user: { email: "ali@example.com", ip_address: "1.2.3.4", id: "u1" },
  message: "hata ali@example.com",
  request: {
    url: "https://api.test/api/reset?token=TOKENVALUE99", method: "POST", data: { password: "hunter2" },
    cookies: { sid: "1" }, env: { REMOTE_ADDR: "1.2.3.4" }, query_string: "token=TOKENVALUE99&code=123456",
    headers: { cookie: "sid=1", authorization: "Bearer zzz", "x-api-key": "k", "content-type": "application/json" },
  },
  exception: { values: [{ type: "Error", value: "fail for 0532 123 45 67 with s3cr3t-value-ENV-123", stacktrace: { frames: [{ filename: "a.js", vars: { password: "p" }, context_line: "const u = 'ali@example.com';", pre_context: ["x"], post_context: ["tel +90 532 123 45 67"] }] } }] },
  breadcrumbs: [
    { category: "http", data: { url: "https://x.test/a?token=T1", body: "secret" } },
    { category: "db.query", message: "SELECT * FROM users WHERE email = 'a@b.co'", data: { params: ["a@b.co"] } },
  ],
  extra: { token: "t", otp: "123456", ok: "yes" },
  spans: [{ description: "GET /a?token=1", data: { "db.statement": "SELECT $1", "http.query": "token=1" } }],
});
const json = JSON.stringify(event);
for (const leaked of ["ali@example.com", "1.2.3.4", "hunter2", "TOKENVALUE99", "123456", "Bearer zzz", "0532", "s3cr3t-value-ENV-123", "a@b.co", "SELECT"]) {
  assert.equal(json.includes(leaked), false, `sızdı: ${leaked}`);
}
assert.equal(event.user, undefined);
assert.equal(event.request.data, undefined);
assert.equal(event.request.headers["content-type"], "application/json");
assert.equal(event.exception.values[0].stacktrace.frames[0].vars, undefined);
assert.equal(event.exception.values[0].stacktrace.frames[0].context_line, "const u = '[email]';");
assert.equal(scrubBreadcrumb({ category: "console", message: "mail a@b.co" }).message, "mail [email]");
assert.equal(scrubEvent(null), null);

console.log("glitchtip scrub smoke ok");
assert.equal(scrubEvent({ contexts: { trace: { trace_id: "0123456789abcdef0123456789abcdef", span_id: "0123456789abcdef" } } }).contexts.trace.trace_id, "0123456789abcdef0123456789abcdef");
