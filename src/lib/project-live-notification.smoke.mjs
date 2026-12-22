import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.INTERNAL_MODE = "false"; // production-wording test: independent of the ambient Internal mode
process.env.ADMIN_NOTIFICATION_EMAIL ||= "admin@example.invalid";
const { notifyProjectLive, projectLiveNotifyEnabled } = await import("./project-live-notification.js");
const { buildDurationMs, releaseEvidence } = await import("./release-evidence.js");
const { adminProjectLiveTemplate } = await import("./mailer.js");

// SQL işlevinin davranışını (db/153) taklit eden bellek içi sahte veritabanı.
function fakeDb({ admins = [] } = {}) {
  const claimed = new Set();
  const userProjects = new Map();
  const projects = new Map();
  const db = async (_strings, id) => {
    const project = projects.get(id);
    if (!project || admins.includes(project.userId)) return [];
    if (claimed.has(id)) return [];
    claimed.add(id);
    const others = [...(userProjects.get(project.userId) ?? [])].filter((other) => other !== id);
    userProjects.set(project.userId, new Set([...(userProjects.get(project.userId) ?? []), id]));
    return [{
      event: others.length === 0 ? "FIRST_LIVE" : "PROJECT_LIVE",
      user_email: `${project.userId}@example.invalid`, user_name: "Ayşe Yılmaz", plan_name: "Başlangıç",
      name: project.name, repo_url: "https://user:ghp_SECRET@github.com/acme/site.git?token=abc", branch: "main",
      build_pack: "nixpacks", domain: "https://site-ab12.apps.example.test", custom_domain: project.custom ?? null,
      signed_up_at: "2026-11-18T08:00:00Z",
    }];
  };
  return { db, add: (id, userId, name, custom) => projects.set(id, { userId, name, custom }) };
}

const quiet = { warn: () => {} };
const sent = [];
const send = async (options) => { sent.push(options); return { delivered: true }; };
const now = () => new Date("2026-11-18T10:14:20Z");
const userNotified = [];
const run = (fake, id, extra = {}) => notifyProjectLive(id, { db: fake.db, send, env: {}, logger: quiet, now, buildDurationMs: 95000, notifyUser: async (d) => { userNotified.push(d); }, ...extra });

// 1) Kullanıcının ilk yayını: "ilk projesini yayınladı"
{
  const fake = fakeDb(); fake.add("d1", "u1", "Site"); sent.length = 0;
  const result = await run(fake, "d1");
  assert.deepEqual([result.sent, result.event], [true, "FIRST_LIVE"]);
  assert.equal(sent.length, 1);
  const mail = adminProjectLiveTemplate(sent[0]);
  assert.match(mail.subject, /İlk projesini yayınladı/);
  for (const label of ["E-posta", "Ad soyad", "Plan", "Proje", "Depo", "Dal", "Derleme yöntemi", "Canlı adres", "Derleme süresi", "Kayıttan yayına"]) {
    assert.match(mail.text, new RegExp(`${label}:`), label);
  }
  assert.match(mail.text, /Nixpacks/);
  assert.match(mail.text, /1 dk 35 sn/, "derleme süresi");
  assert.match(mail.text, /2 sa 14 dk/, "kayıttan yayına");
  assert.match(mail.html, /Yönetici bildirimi/);
  // Sır sızıntısı yok: depo adresindeki kullanıcı bilgisi ve sorgu atılır.
  assert.ok(!/ghp_SECRET|token=abc|user:/.test(mail.text + mail.html));
  assert.match(mail.text, /https:\/\/github\.com\/acme\/site\.git/);
  console.log("✓ ilk yayın: İlk projesini yayınladı, tüm satırlar, sır yok");
}

// 2) Aynı kullanıcının ikinci yeni projesi: "Yeni proje yayında"; özel alan adı öncelikli
{
  const fake = fakeDb(); fake.add("a", "u1", "Birinci"); fake.add("b", "u1", "İkinci", "www.musteri.com"); sent.length = 0;
  assert.equal((await run(fake, "a")).event, "FIRST_LIVE");
  const second = await run(fake, "b");
  assert.deepEqual([second.sent, second.event], [true, "PROJECT_LIVE"]);
  const mail = adminProjectLiveTemplate(sent[1]);
  assert.match(mail.subject, /Yeni proje yayında: İkinci/);
  assert.match(mail.text, /Canlı adres: https:\/\/www\.musteri\.com/);
  console.log("✓ yeni proje yayında (özel alan adı)");
}

// 3) Yeniden dağıtım ve tekrar çağrı: mail yok (proje başına tek)
{
  const fake = fakeDb(); fake.add("d1", "u1", "Site"); sent.length = 0;
  await run(fake, "d1");
  for (let i = 0; i < 3; i++) assert.deepEqual(await run(fake, "d1"), { sent: false, reason: "not-claimed" });
  assert.equal(sent.length, 1);
  console.log("✓ yeniden dağıtım / yinelenen çağrı mail üretmez (dedupe)");
}

// 4) Eşzamanlı çağrılarda tek mail
{
  const fake = fakeDb(); fake.add("d1", "u1", "Site"); sent.length = 0;
  await Promise.all([run(fake, "d1"), run(fake, "d1"), run(fake, "d1")]);
  assert.equal(sent.length, 1);
  console.log("✓ eşzamanlı çağrılarda tek mail");
}

// 5) Yönetici/dahili hesap ve bilinmeyen proje: mail yok
{
  const fake = fakeDb({ admins: ["root"] }); fake.add("p", "root", "Platform"); sent.length = 0;
  assert.equal((await run(fake, "p")).sent, false);
  assert.equal((await run(fake, "missing")).sent, false);
  assert.equal(sent.length, 0);
  console.log("✓ yönetici hesabı ve bilinmeyen proje dışlanır");
}

// 6) Hata yalıtımı: SMTP ve veritabanı hatası fırlatılmaz, günlüğe yazılır
{
  const warnings = [];
  const fake = fakeDb(); fake.add("d1", "u1", "Site");
  const smtp = await notifyProjectLive("d1", { db: fake.db, send: async () => { throw Error("SMTP down"); }, env: {}, logger: { warn: (m) => warnings.push(m) } });
  assert.deepEqual(smtp, { sent: false, reason: "error" });
  const broken = await notifyProjectLive("d2", { db: async () => { throw Error("db down"); }, send, env: {}, logger: { warn: (m) => warnings.push(m) } });
  assert.deepEqual(broken, { sent: false, reason: "error" });
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /SMTP down/);
  console.log("✓ SMTP/DB hatası dağıtımı engellemez, günlüğe yazılır");
}

// 7) Anahtar: varsayılan açık; kapalıyken olay yine kaydedilir ama mail gitmez
{
  assert.equal(projectLiveNotifyEnabled({}), true);
  assert.equal(projectLiveNotifyEnabled({ ADMIN_NOTIFY_PROJECT_LIVE: "true" }), true);
  for (const off of ["false", "0", "off", "NO"]) assert.equal(projectLiveNotifyEnabled({ ADMIN_NOTIFY_PROJECT_LIVE: off }), false);
  const fake = fakeDb(); fake.add("d1", "u1", "Site"); sent.length = 0;
  const off = await run(fake, "d1", { env: { ADMIN_NOTIFY_PROJECT_LIVE: "false" } });
  assert.deepEqual([off.sent, off.reason], [false, "disabled"]);
  assert.equal(sent.length, 0);
  // Sonradan açılınca aynı proje yeniden "yeni" sayılmaz.
  assert.equal((await run(fake, "d1")).reason, "not-claimed");
  console.log("✓ ADMIN_NOTIFY_PROJECT_LIVE anahtarı");
}

// 8) Derleme süresi
assert.equal(buildDurationMs({ started_at: "2026-11-18T10:00:00Z", finished_at: "2026-11-18T10:01:35Z" }), 95000);
assert.equal(buildDurationMs({ created_at: "2026-11-18T10:00:00Z", finished_at: "2026-11-18T10:00:10Z" }), 10000);
assert.equal(buildDurationMs({ finished_at: "2026-11-18T10:00:10Z" }), null);
assert.equal(buildDurationMs(undefined), null);
assert.equal(releaseEvidence([{ status: "finished", started_at: "2026-11-18T10:00:00Z", finished_at: "2026-11-18T10:00:30Z" }]).publishedBuildMs, 30000);

// 9) Bağlantı: setStatus yalnız yayına çıkışta çağırır ve hatası dağıtımı bozmaz (void + yutulan hata)
const deployments = readFileSync(new URL("./deployments.js", import.meta.url), "utf8");
assert.match(deployments, /if \(becameLive\) \{[\s\S]*?void notifyProjectLive\(deploymentId/);
console.log("PASS: ilk yayın, yeni proje, yeniden dağıtımda sessizlik, dedupe, hata yalıtımı, anahtar");

// ---- Kullanıcıya "ilk projen yayında" tebriği ----
{
  const { notifyUserFirstLive, firstLiveUserMailEnabled } = await import("./project-live-notification.js");
  const { firstLiveCopy, FIRST_LIVE_LANGS } = await import("./first-live-copy.js");
  const { firstLiveTemplate } = await import("./mailer.js");
  userNotified.length = 0;
  const f1 = fakeDb(); f1.add("a1", "u9", "Blog"); f1.add("a2", "u9", "Api");
  await run(f1, "a1"); await run(f1, "a2"); await run(f1, "a1");
  assert.deepEqual(userNotified, ["a1"], "only the user's first live project congratulates the user, once");
  userNotified.length = 0;
  const f2 = fakeDb(); f2.add("b1", "u8", "Shop");
  await run(f2, "b1", { env: { USER_NOTIFY_FIRST_LIVE: "false" } });
  assert.equal(userNotified.length, 0, "USER_NOTIFY_FIRST_LIVE=false disables it");
  assert.equal(firstLiveUserMailEnabled({}), true);

  const recipient = { user_id: "u1", recipient_email: "a@example.test", recipient_name: "Ada Lovelace", recipient_language: "tr", deployment_id: "d1", project_name: "blog", domain: "https://blog-1a2b3c.apps.deployvera.com", custom_domain: null, exposure: "PUBLIC" };
  const mails = [];
  const okDb = async () => [recipient];
  let r = await notifyUserFirstLive("d1", { db: okDb, send: async (m) => { mails.push(m); return { delivered: true }; }, isSuppressed: async () => false, logger: quiet });
  assert.deepEqual(r, { sent: true }); assert.equal(mails[0].lang, "tr"); assert.equal(mails[0].project, "blog");
  r = await notifyUserFirstLive("d1", { db: okDb, send: async () => ({ delivered: true }), isSuppressed: async () => true, logger: quiet });
  assert.equal(r.reason, "suppressed");
  r = await notifyUserFirstLive("d1", { db: async () => [], send: async () => ({ delivered: true }), isSuppressed: async () => false, logger: quiet });
  assert.equal(r.reason, "no-recipient");
  r = await notifyUserFirstLive("d1", { db: async () => { throw Error("db"); }, logger: quiet });
  assert.equal(r.reason, "error");

  for (const lang of FIRST_LIVE_LANGS) for (const hasUrl of [true, false]) {
    const c = firstLiveCopy({ lang, firstName: "Ada", project: "blog", hasUrl });
    for (const k of ["subject", "greeting", "lead", "where", "next", "cta", "sign"]) assert.ok(c[k] && !/undefined/.test(c[k]), `${lang}/${k}`);
  }
  const pub = firstLiveTemplate({ name: "Ada", lang: "tr", project: "blog", domain: "https://blog-1a2b3c.apps.deployvera.com", customDomain: "blog.example.com", exposure: "PUBLIC", panel: "https://deployvera.com" });
  assert.match(pub.subject, /ilk projeniz yayında/i);
  assert.match(pub.text, /https:\/\/blog\.example\.com/, "custom domain preferred");
  const priv = firstLiveTemplate({ name: "Ada", lang: "en", project: "worker", domain: "https://w.apps.deployvera.com", exposure: "PRIVATE", deploymentId: "d7", panel: "https://deployvera.com" });
  assert.doesNotMatch(priv.text, /apps\.deployvera\.com/, "private apps do not expose an address");
  assert.match(priv.text, /clientarea\/deployments\/d7/);
  console.log("✓ ilk proje tebriği: yalnız ilk canlı projede, bir kez; bastırma, özel ağ, 5 dil");
}
