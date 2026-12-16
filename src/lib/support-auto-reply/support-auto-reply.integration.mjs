import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";
// Gerçek PostgreSQL'e karşı (db/241): sahiplenme, tek-seferlik, insan yanıtı, yaş sınırı, hız sınırı, kilit altında yeniden doğrulama.
// Yalnız NODE_ENV=test ve loopback veritabanında çalışır.
const env = process.env;
if (env.NODE_ENV !== "test" || env.DB_HOST !== "127.0.0.1") throw Error("Disposable local test database required");
const common = { host: env.DB_HOST, port: Number(env.DB_PORT), database: env.DB_NAME, onnotice: () => {} };
const owner = postgres({ ...common, username: env.DB_OWNER_USER ?? env.DB_OWNER, password: env.DB_OWNER_PASSWORD });
const app = postgres({ ...common, username: env.DB_USER ?? "hosting_app", password: env.DB_PASSWORD });
const tag = crypto.randomUUID().slice(0, 6);
const userIds = [];
const since = new Date(Date.now() - 3600_000);
const claim = (limit = 10, minAge = 20, maxAge = 30, perDay = 4, s = since) =>
  app`SELECT * FROM support_auto_reply_claim(${limit}, ${minAge}, ${maxAge}, ${perDay}, ${s})`;

async function user(label, role = "user") {
  const [u] = await owner`INSERT INTO users(email,password,name,role,status,email_verified,preferred_language)
    VALUES(${`${label}-${tag}@${label}-${tag}.dev`},'x',${`Ada ${label}`},${role},'ACTIVE',true,'tr') RETURNING id`;
  userIds.push(u.id);
  return u.id;
}
async function ticket(uid, { createdMinAgo = 5, msgMinAgo = 2, body = "Merhaba, sorum var" } = {}) {
  const [t] = await owner`INSERT INTO tickets(user_id,department,subject,created_at,updated_at)
    VALUES(${uid},'TECHNICAL','Konu '||${tag},now() - make_interval(mins => ${createdMinAgo}),now()) RETURNING id`;
  const [m] = await owner`INSERT INTO ticket_messages(ticket_id,sender_id,sender_role,author_name,body,created_at)
    VALUES(${t.id},${uid},'CUSTOMER','Ada',${body},now() - make_interval(mins => ${msgMinAgo})) RETURNING id`;
  return { id: t.id, mid: m.id };
}
const status = async (id) => (await owner`SELECT status FROM tickets WHERE id=${id}`)[0].status;
const row = async (mid) => (await owner`SELECT * FROM ticket_auto_replies WHERE message_id=${mid}`)[0];

try {
  const admin = await user("admin", "admin");
  const c1 = await user("c1");

  // 1) sahiplenme + tek seferlik
  const a = await ticket(c1);
  const first = await claim();
  assert.ok(first.some((r) => r.claimed_message_id === a.mid), "yeni mesaj sahiplenilir");
  assert.equal((await claim()).filter((r) => r.claimed_message_id === a.mid).length, 0, "aynı mesaj ikinci kez sahiplenilmez");
  assert.equal((await row(a.mid)).status, "CLAIMED");

  // 2) bağlam + yanıt: WAITING_CUSTOMER, otomatik işaretli, tek yanıt
  const [ctx] = await app`SELECT * FROM support_auto_reply_context(${a.mid})`;
  assert.equal(ctx.ticket_id, a.id); assert.equal(ctx.user_language, "tr"); assert.equal(ctx.user_name, "Ada c1");
  assert.equal((await app`SELECT support_auto_reply_post(${a.mid}, ${"Merhaba, tamam."}, ${"REPLIED"}, ${"ANSWER"}, ${true}, ${"ANSWERED"}) AS ok`)[0].ok, true);
  assert.equal(await status(a.id), "WAITING_CUSTOMER");
  const [bot] = await owner`SELECT * FROM ticket_messages WHERE ticket_id=${a.id} AND sender_role='SUPPORT'`;
  assert.equal(bot.is_auto_reply, true); assert.equal(bot.sender_id, admin); assert.match(bot.author_name, /otomatik/);
  assert.equal((await app`SELECT support_auto_reply_post(${a.mid}, ${"ikinci"}, ${"REPLIED"}, ${"ANSWER"}, ${true}, ${"x"}) AS ok`)[0].ok, false, "ikinci yanıt yazılmaz");
  assert.equal((await owner`SELECT count(*)::int AS n FROM ticket_messages WHERE ticket_id=${a.id} AND sender_role='SUPPORT'`)[0].n, 1);
  const admins = (await app`SELECT * FROM admin_get_ticket_messages(${a.id})`).filter((m) => m.sender_role === "SUPPORT");
  assert.equal(admins.length, 1, "admin görünümü botu da listeler (author_name ile ayırt edilir)");

  // 3) devir: talep WAITING_SUPPORT'ta kalır; sonraki müşteri mesajı bir daha sahiplenilmez
  const e = await ticket(c1, { body: "Codeberg açar mısınız" });
  await claim();
  assert.equal((await app`SELECT support_auto_reply_post(${e.mid}, ${"ilettim"}, ${"ESCALATED"}, ${"ESCALATE"}, ${false}, ${"MODEL_ESCALATE"}) AS ok`)[0].ok, true);
  assert.equal(await status(e.id), "WAITING_SUPPORT");
  const [follow] = await owner`INSERT INTO ticket_messages(ticket_id,sender_id,sender_role,author_name,body,created_at)
    VALUES(${e.id},${c1},'CUSTOMER','Ada','acil',now() - interval '1 minute') RETURNING id`;
  await claim();
  assert.equal((await row(follow.id)).reason, "TICKET_LIMIT");

  // 4) insan yanıtladıysa sahiplenme yok
  const h = await ticket(c1);
  await owner`INSERT INTO ticket_messages(ticket_id,sender_id,sender_role,author_name,body) VALUES(${h.id},${admin},'SUPPORT','Admin','elle yanıt')`;
  assert.equal((await claim()).filter((r) => r.claimed_message_id === h.mid).length, 0);
  assert.equal(await row(h.mid), undefined, "insanlı talepte kayıt bile açılmaz");

  // 5) eski talep (SINCE öncesi), çok taze mesaj, çok eski mesaj
  const old = await ticket(c1, { createdMinAgo: 7200, msgMinAgo: 2 });
  const fresh = await ticket(c1, { msgMinAgo: 0 });
  const stale = await ticket(c1, { msgMinAgo: 120 });
  const got = (await claim()).map((r) => r.claimed_message_id);
  for (const x of [old, fresh, stale]) assert.ok(!got.includes(x.mid));

  // 6) kapalı talep sahiplenilmez; yalnız son müşteri mesajı yanıtlanır
  const closed = await ticket(c1);
  await owner`UPDATE tickets SET status='CLOSED' WHERE id=${closed.id}`;
  const two = await ticket(c1, { msgMinAgo: 6 });
  await owner`INSERT INTO ticket_messages(ticket_id,sender_id,sender_role,author_name,body,created_at) VALUES(${two.id},${c1},'CUSTOMER','Ada','ikinci',now() - interval '1 minute')`;
  const got2 = (await claim()).map((r) => r.claimed_message_id);
  assert.ok(!got2.includes(closed.mid)); assert.ok(!got2.includes(two.mid), "eski mesaj, yeni mesaj varken sahiplenilmez");

  // 7) kilit altında yeniden doğrulama: sahiplendikten sonra insan yanıtlarsa post vazgeçer
  const c2 = await user("c2");
  const r = await ticket(c2);
  await claim();
  await owner`INSERT INTO ticket_messages(ticket_id,sender_id,sender_role,author_name,body) VALUES(${r.id},${admin},'SUPPORT','Admin','ben baktım')`;
  assert.equal((await app`SELECT support_auto_reply_post(${r.mid}, ${"bot"}, ${"REPLIED"}, ${"ANSWER"}, ${true}, ${"x"}) AS ok`)[0].ok, false);
  assert.equal((await row(r.mid)).reason, "HUMAN_REPLIED");

  // 8) müşteri başına günlük sınır
  const c3 = await user("c3");
  for (let i = 0; i < 2; i++) { const t = await ticket(c3); await claim(10, 20, 30, 2); await app`SELECT support_auto_reply_finish(${t.mid}, ${"REPLIED"}, ${"ANSWER"}, ${"x"})`; }
  const limited = await ticket(c3);
  await claim(10, 20, 30, 2);
  assert.equal((await row(limited.mid)).reason, "RATE_LIMIT");

  // 9) üslup örnekleri: insan yanıtı var, bot yanıtı yok
  const ex = await app`SELECT * FROM support_auto_reply_style_examples(20)`;
  assert.ok(ex.some((x) => x.reply_body === "elle yanıt")); assert.ok(!ex.some((x) => x.reply_body === "Merhaba, tamam."));

  // 9b) MCP geri bildirim kayıtları yanıtlanmaz; sahiplenip çöken kayıt 10 dk sonra FAILED olur
  const mcp = await ticket(c1);
  await owner`UPDATE tickets SET source='MCP' WHERE id=${mcp.id}`;
  const crash = await ticket(c1);
  await claim();
  assert.equal(await row(mcp.mid), undefined, "MCP kaydı sahiplenilmez");
  await owner`UPDATE ticket_auto_replies SET created_at = now() - interval '20 minutes' WHERE message_id=${crash.mid}`;
  await claim();
  assert.equal((await row(crash.mid)).reason, "STALE_CLAIM"); assert.equal((await row(crash.mid)).status, "FAILED");

  // 10) kullanıcı bağlamında çağrı reddedilir
  await assert.rejects(app.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${c1}, true)`;
    await tx`SELECT * FROM support_auto_reply_claim(1, 0, 30, 4, ${since})`;
  }), /SUPPORT_AUTO_REPLY_SERVER_ONLY/);
  // ve tabloya doğrudan erişim yok
  await assert.rejects(app`SELECT * FROM ticket_auto_replies LIMIT 1`);

  console.log("✓ support auto-reply (PostgreSQL): sahiplenme, tek seferlik, insan yanıtı, yaş/since, hız sınırı, kilit altında doğrulama");
} finally {
  await owner`DELETE FROM tickets WHERE user_id = ANY(${userIds})`;
  await owner`DELETE FROM users WHERE id = ANY(${userIds})`;
  await owner.end(); await app.end();
}
