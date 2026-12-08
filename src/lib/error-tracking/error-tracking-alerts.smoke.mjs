import assert from "node:assert/strict";
import { startFakeGlitchTip } from "./fake-glitchtip.mjs";
import { createMemoryStore } from "./memory-store.mjs";
import { createGlitchTipClient } from "./client.js";
import { createAlertLimiter } from "./alerts.js";
import { notifyNewIssues, ALERT_CURSOR_MARGIN_MS } from "./poll-alerts.js";

const BOT = "bot-token-for-tests";
const fake = await startFakeGlitchTip({ token: BOT });
const client = createGlitchTipClient({ adminUrl: fake.url, botToken: BOT });

const T0 = Date.parse("2026-12-08T12:00:00Z");
let clock = T0;
const now = () => clock;
const iso = (t) => new Date(t).toISOString();

const services = new Map();
const users = new Map([
  ["user-a", { email: "owner-a@example.test", name: "Ada", lang: "tr" }],
  ["user-b", { email: "owner-b@example.test", name: "Bob", lang: "en" }],
]);
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const store = createMemoryStore({ services, users });
const logs = [];
const logger = { warn: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)), log: (m) => logs.push(String(m)) };

/** Hizmet + GlitchTip projesi + etkin satır; satır T0'da açılmış sayılır. */
async function addTracked(n, user, label) {
  const id = uid(n);
  services.set(id, { id, user_id: user, label, status: "ACTIVE", plan_id: "container-standard", unit_price: 29, is_trial: false });
  const o = await client.createOrganization(`DV-${String(n).padStart(8, "0")}`);
  const team = await client.createTeam(o.slug, `team-${n}`);
  const project = await client.createProject(o.slug, team.slug, { name: `svc-${n}` });
  const row = await store.create(id, { orgSlug: o.slug, teamSlug: team.slug, projectSlug: project.slug, projectId: project.id, keyPublic: "k".repeat(16) });
  row.created_at = new Date(T0); store.rows.get(id).created_at = new Date(T0);
  return { id, org: o.slug, project: project.slug };
}
const A = await addTracked(1, "user-a", "Mağaza");
const B = await addTracked(2, "user-b", "Blog");
const seed = (t, ms, over = {}) => fake.seedIssue(t.org, t.project, { firstSeen: iso(ms), lastSeen: iso(ms), ...over });

const sent = [];
const send = async (m) => { sent.push(m); };
const limiter = () => createAlertLimiter({ redis: null, now });
let lim = limiter();
const run = (extra = {}) => notifyNewIssues({ client, store, limiter: lim, send, now, logger, ...extra });

// 1) Etkinleştirmeden ÖNCE var olan sorun: e-posta yok. İmleç = created_at.
const old = seed(A, T0 - 3600_000, { title: "OldError before enable" });
clock = T0 + 30_000;
let st = await run();
assert.equal(sent.length, 0, "önceden var olan sorun için e-posta yok");
assert.equal(st.checked, 2);
assert.ok((store.rows.get(A.id).last_alert_at?.getTime() ?? T0) >= T0, "imleç created_at'ten geri gitmez");
console.log("✓ önceden var olan sorunlar e-posta üretmez");

// 2) Yeni sorun: tek e-posta, yalnız başlık + hizmet etiketi + hizmet kimliği + sahip.
clock = T0 + 5 * 60_000;
const n1 = seed(A, T0 + 4 * 60_000, { title: "TypeError: cannot read x" });
st = await run();
assert.equal(sent.length, 1);
assert.deepEqual(sent[0], { userId: "user-a", to: "owner-a@example.test", lang: "tr", title: "TypeError: cannot read x", projectName: "Mağaza", serviceId: A.id });
assert.equal(st.mailed, 1);
// tekrar çalıştır: tekrar e-posta yok (imleç ilerledi)
await run(); await run();
assert.equal(sent.length, 1, "aynı sorun için ikinci e-posta yok");
assert.ok(store.rows.get(A.id).last_alert_at.getTime() >= Date.parse(n1.firstSeen), "imleç yeni sorunun firstSeen değerine ilerler");
console.log("✓ yeni sorun için tek e-posta, imleç ilerler");

// 3) Sahiplik: B'nin sorunu B'ye gider, A'ya değil.
clock = T0 + 10 * 60_000;
seed(B, T0 + 9 * 60_000, { title: "Blog crash" });
await run();
assert.equal(sent.length, 2);
assert.equal(sent[1].to, "owner-b@example.test");
assert.equal(sent[1].serviceId, B.id);
console.log("✓ e-posta yalnız hizmet sahibine");

// 4) Sınır: aynı başlık saatte 1; günlük 20.
clock = T0 + 20 * 60_000;
seed(A, T0 + 19 * 60_000, { title: "TypeError: cannot read x" }); // aynı başlık, saat içinde
await run();
assert.equal(sent.length, 2, "aynı (hizmet, başlık) saatte en çok 1 e-posta");
clock = T0 + 30 * 60_000;
lim = limiter(); // yeni sayaç: günlük sınır
const before = sent.length;
for (let i = 0; i < 25; i += 1) seed(B, T0 + 25 * 60_000 + i * 1000, { title: `Burst error ${i}` });
for (let i = 0; i < 6; i += 1) { clock += 120_000; await run(); }
const burst = sent.length - before;
assert.ok(burst >= 1 && burst <= 20, `günlük sınır (${burst})`);
assert.ok(sent.filter((m) => m.serviceId === B.id).length <= 20 + 1);
console.log("✓ saatlik ve günlük sınırlar uygulanır");

// 5) Askıdaki satır atlanır; geri etkin olunca askıdayken gelen sorun için e-posta gitmez? (imleç ilerlemedi → gider)
await store.setStatus(A.id, "suspended");
clock += 10 * 60_000;
seed(A, clock - 60_000, { title: "While suspended" });
const cnt = sent.length;
lim = limiter();
await run();
assert.equal(sent.length, cnt, "askıdaki satır yoklanmaz");
const calls = fake.state.calls.length;
await run();
assert.ok(!fake.state.calls.slice(calls).some((c) => c.path.includes(`/${A.project}/`)), "askıdaki proje için GlitchTip çağrısı yok");
console.log("✓ askıdaki satırlar atlanır");

// 6) GlitchTip hatası: imleç ilerlemez, çökmez; sonra toparlanır.
await store.setStatus(A.id, "active");
const C = await addTracked(3, "user-a", "Servis C");
clock += 60_000;
const cBefore = store.rows.get(C.id).last_alert_at;
seed(C, clock - 30_000, { title: "Upstream flaky" });
fake.state.failures.push({ match: new RegExp(`GET /api/0/projects/${C.org}/${C.project}/issues/`), status: 500, times: 1 });
const sentBefore = sent.length;
st = await run();
assert.ok(st.failed >= 1);
assert.equal(store.rows.get(C.id).last_alert_at, cBefore, "başarısız okumada imleç ilerlemez");
assert.ok(!sent.some((m) => m.title === "Upstream flaky"));
await run();
assert.ok(sent.slice(sentBefore).some((m) => m.title === "Upstream flaky" && m.serviceId === C.id), "sonraki turda e-posta gider");
// zaman aşımı: takılan GlitchTip çağrısı tur kilitlemez
clock += 60_000;
seed(C, clock - 1000, { title: "After hang" });
fake.state.hang = new RegExp(`GET /api/0/projects/${C.org}/${C.project}/issues/`);
const t0 = Date.now();
await run({ timeoutMs: 150 });
assert.ok(Date.now() - t0 < 3000, "zaman aşımı");
fake.state.hang = null;
console.log("✓ GlitchTip hatası/zaman aşımı: imleç ilerlemez, çökme yok");

// 7) E-posta gönderme hatası tüm turu bozmaz; olay içeriği mailde yok.
clock += 60_000;
seed(B, clock - 1000, { title: "MAILFAIL boom" });
seed(C, clock - 900, { title: "Fine one" });
lim = limiter();
const failingSend = async (m) => { if (m.title.includes("MAILFAIL")) throw new Error("smtp down owner-b@example.test"); sent.push(m); };
await notifyNewIssues({ client, store, limiter: lim, send: failingSend, now, logger });
assert.ok(sent.some((m) => m.title === "Fine one"));
for (const m of sent) assert.deepEqual(Object.keys(m).sort(), ["lang", "projectName", "serviceId", "title", "to", "userId"], "mailde olay içeriği/yığın yok");

// 8) Loglar: adres, başlık, slug yok.
const logText = logs.join("\n");
for (const secret of ["owner-a@example.test", "owner-b@example.test", "TypeError", "MAILFAIL", "Burst error", BOT, "victim@example.com", "hunter2", C.org, A.org]) {
  assert.ok(!logText.includes(secret), `log sızıntısı: ${secret}`);
}
console.log("✓ loglarda adres/başlık/token/slug yok");

// 9) Güvenlik payı: imleç hiçbir zaman now-margin'in altında kalmaz (sorunsuz tur sonrası).
clock += 10 * 60_000;
await run();
assert.ok(store.rows.get(B.id).last_alert_at.getTime() >= clock - ALERT_CURSOR_MARGIN_MS - 1);
console.log("✓ imleç now-1dk'ya ilerler");

await fake.close();
console.log("error-tracking-alerts smoke OK");
