// Yönetici MCP onay yaşam döngüsü: gerçek Postgres (db/150), Coolify/destek eylemleri sahte.
// Çalıştırma: CI ortam değişkenleriyle, `npm run db:migrate` sonrası.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";
import { createRealData } from "../../scripts/ops/lib/admin-mcp-data.mjs";

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
// Every fixture customer shares the example.test domain and was just created, which the bulk-signup rule
// (SIGNUP_BULK_DOMAIN_LIMIT, default 3) correctly flags and skips. This test is about approvals, not that rule.
process.env.SIGNUP_BULK_DOMAIN_LIMIT = "1000";
const sqlApp = (await import("../config/db.js")).default;
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD, onnotice: () => {} });

const calls = [];
const offerMails = [];
const announceMails = [];
let offerFailUser = null;
let offerRejectAll = false;
let offerOutcome = null; // sonraki gönderimlerin sonucu ("suppressed" vb.); null = "sent"
let failNext = false;
const actions = {
  redeploy: async (userId, id) => { calls.push(["redeploy", userId, id]); if (failNext) { failNext = false; throw new Error("boom"); } return { status: "QUEUED" }; },
  restart: async (userId, id) => { calls.push(["restart", userId, id]); return { status: "BUILDING" }; },
  cancelBuild: async (userId, id, buildId) => { calls.push(["cancelBuild", userId, id, buildId]); return { status: "STOPPED" }; },
  replyTicket: async (adminId, id, message) => { calls.push(["replyTicket", adminId, id, message]); return { status: "WAITING_CUSTOMER" }; },
  sendUpgradeOfferMail: async (args) => {
    offerMails.push(args);
    if (args.userId === offerFailUser) return Promise.reject(new Error("smtp boom to someone@example.test"));
    if (offerRejectAll) return "rejected";
    if (offerOutcome) return offerOutcome;
    return { outcome: "sent", messageId: `<${args.userId}@mail.test>`, subject: `S-${args.lang}-${args.project}` };
  },
  sendFeatureAnnouncementMail: async (args) => { announceMails.push(args); return "sent"; },
  buildStatus: async (_app, buildId) => (buildId === "bld-running" ? "in_progress" : buildId === "bld-done" ? "finished" : null),
};
const data = createRealData({ sql: owner, actions, log: () => {} });
const refusal = (fn) => fn().then(() => assert.fail("refusal expected"), (error) => { assert.equal(error.name, "ToolRefusal", error.message); return error.code; });
const approve = async (id, adminId, decision = "approved") =>
  (await sqlApp`SELECT admin_mcp_approval_decide(${id}, ${adminId}, ${decision}) AS outcome`)[0].outcome;
const row = async (id) => (await owner`SELECT * FROM admin_mcp_approvals WHERE id = ${id}`)[0];

const created = { users: [] };
try {
  const mk = async (role) => {
    const [u] = await owner`INSERT INTO users (email, password, role, status, email_verified)
      VALUES (${`amcp-${crypto.randomUUID()}@example.test`}, 'x', ${role}, 'ACTIVE', true) RETURNING id`;
    created.users.push(u.id);
    return u.id;
  };
  const adminId = await mk("admin");
  const customer = await mk("user");
  const [plan] = await owner`SELECT id FROM plans LIMIT 1`;
  const [svc] = await owner`INSERT INTO services(user_id, plan_id, unit_price, status) VALUES (${customer}, ${plan.id}, 0, 'ACTIVE') RETURNING id`;
  const [dep] = await owner`INSERT INTO deployments(user_id, service_id, name, status, coolify_app_uuid)
    VALUES (${customer}, ${svc.id}, 'amcp-demo', 'LIVE', ${crypto.randomUUID()}) RETURNING id`;
  const [ticket] = await owner`INSERT INTO tickets(user_id, department, subject) VALUES (${customer}, 'TECHNICAL', 'secret subject') RETURNING id, number`;
  const [closed] = await owner`INSERT INTO tickets(user_id, department, subject, status) VALUES (${customer}, 'TECHNICAL', 'closed ticket subject', 'CLOSED') RETURNING id`;

  // 1) Oluşturma + yinelenen bekleyen onay yeniden kullanılır
  const a1 = await data.redeploy_deployment({ deployment_id: dep.id });
  assert.equal(a1.status, "approval_required");
  assert.match(a1.summary, /^Redeploy deployment amcp-demo$/);
  assert.ok(!/@|secret/.test(JSON.stringify(a1)));
  assert.equal((await data.redeploy_deployment({ deployment_id: dep.id })).approval_id, a1.approval_id);
  assert.equal((await row(a1.approval_id)).status, "pending");
  assert.equal(calls.length, 0);

  // 2) Onaysız / bekleyen: reddedilir
  assert.equal(await refusal(() => data.redeploy_deployment({ deployment_id: dep.id, approval_id: a1.approval_id })), "APPROVAL_PENDING");

  // 3) Uygulama rolü tabloya doğrudan erişemez; yalnız admin karar verebilir
  await assert.rejects(() => sqlApp`SELECT * FROM admin_mcp_approvals`, /permission denied/);
  await assert.rejects(() => sqlApp`UPDATE admin_mcp_approvals SET status = 'approved'`, /permission denied/);
  assert.equal(await approve(a1.approval_id, customer), "not_found");
  assert.equal((await sqlApp`SELECT * FROM admin_mcp_approval_get(${a1.approval_id}, ${customer})`).length, 0);
  const [seen] = await sqlApp`SELECT * FROM admin_mcp_approval_get(${a1.approval_id}, ${adminId})`;
  assert.equal(seen.status, "pending");
  assert.equal(seen.action, "redeploy_deployment");

  // 4) Onay -> iki eşzamanlı çalıştırma: yalnız biri yürür (FOR UPDATE, tek kullanım)
  assert.equal(await approve(a1.approval_id, adminId), "approved");
  assert.equal(await approve(a1.approval_id, adminId), "not_pending");
  const race = await Promise.allSettled([
    data.redeploy_deployment({ deployment_id: dep.id, approval_id: a1.approval_id }),
    data.redeploy_deployment({ deployment_id: dep.id, approval_id: a1.approval_id }),
  ]);
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(race.find((r) => r.status === "rejected").reason.code, "APPROVAL_USED");
  assert.deepEqual(calls, [["redeploy", customer, dep.id]]);
  const used = await row(a1.approval_id);
  assert.equal(used.status, "used");
  assert.ok(used.used_at && used.decided_at);
  assert.equal(used.decided_by, adminId);
  const [audit] = await owner`SELECT * FROM admin_audit WHERE action = 'DEPLOYMENT_DEPLOY' AND target_id = ${dep.id}`;
  assert.equal(audit.admin_id, adminId);
  assert.equal(audit.detail.source, "admin-mcp");
  assert.equal(audit.detail.result, "success");
  assert.equal(audit.detail.approval_id, a1.approval_id);

  // 5) Reddedilen onay
  const a2 = await data.restart_deployment({ deployment_id: dep.id });
  assert.equal(await approve(a2.approval_id, adminId, "denied"), "denied");
  assert.equal(await refusal(() => data.restart_deployment({ deployment_id: dep.id, approval_id: a2.approval_id })), "APPROVAL_DENIED");

  // 6) Süresi dolan onay (onaylanmış olsa bile) ve süresi dolmuş bekleyen karar
  const a3 = await data.restart_deployment({ deployment_id: dep.id });
  assert.equal(await approve(a3.approval_id, adminId), "approved");
  await owner`UPDATE admin_mcp_approvals SET expires_at = now() - interval '1 second' WHERE id = ${a3.approval_id}`;
  assert.equal(await refusal(() => data.restart_deployment({ deployment_id: dep.id, approval_id: a3.approval_id })), "APPROVAL_EXPIRED");
  assert.equal((await row(a3.approval_id)).status, "expired");
  const a4 = await data.restart_deployment({ deployment_id: dep.id });
  await owner`UPDATE admin_mcp_approvals SET expires_at = now() - interval '1 second' WHERE id = ${a4.approval_id}`;
  assert.equal((await sqlApp`SELECT * FROM admin_mcp_approval_get(${a4.approval_id}, ${adminId})`)[0].status, "expired");
  assert.equal(await approve(a4.approval_id, adminId), "expired");
  assert.equal((await data.check_admin_approval({ approval_id: a4.approval_id })).status, "expired");
  assert.equal(calls.length, 1);

  // 7) reply_ticket: değişen mesaj reddedilir, doğru mesaj yürür, metin yansımaz
  const message = "Merhaba, sorun giderildi.";
  const t1 = await data.reply_ticket({ ticket_id: ticket.id, message });
  assert.match(t1.summary, new RegExp(`ticket #${ticket.number}$`));
  assert.ok(!t1.summary.includes("Merhaba") && !JSON.stringify(t1).includes("secret subject"));
  const [shown] = await sqlApp`SELECT * FROM admin_mcp_approval_get(${t1.approval_id}, ${adminId})`;
  assert.equal(shown.payload.message, message, "approval page must be able to show the full message");
  assert.equal(await approve(t1.approval_id, adminId), "approved");
  assert.equal(await refusal(() => data.reply_ticket({ ticket_id: ticket.id, message: `${message} Ek.`, approval_id: t1.approval_id })), "APPROVAL_MISMATCH");
  assert.equal((await row(t1.approval_id)).status, "approved");
  const sent = await data.reply_ticket({ ticket_id: ticket.id, message, approval_id: t1.approval_id });
  assert.equal(sent.status, "executed");
  assert.ok(!JSON.stringify(sent).includes("Merhaba"));
  assert.deepEqual(calls.at(-1), ["replyTicket", adminId, ticket.id, message]);
  const [replyAudit] = await owner`SELECT * FROM admin_audit WHERE action = 'TICKET_REPLY' AND target_id = ${ticket.id}`;
  assert.equal(replyAudit.detail.message_length, message.length);
  assert.ok(!JSON.stringify(replyAudit.detail).includes("Merhaba"));
  assert.equal(await refusal(() => data.reply_ticket({ ticket_id: closed.id, message })), "ACTION_NOT_POSSIBLE");
  assert.equal(await refusal(() => data.reply_ticket({ ticket_id: crypto.randomUUID(), message })), "TARGET_NOT_FOUND");

  // 8) cancel_build: yalnız süren derleme
  assert.equal(await refusal(() => data.cancel_build({ deployment_id: dep.id, build_id: "bld-done" })), "ACTION_NOT_POSSIBLE");
  assert.equal(await refusal(() => data.cancel_build({ deployment_id: dep.id, build_id: "bld-missing" })), "TARGET_NOT_FOUND");
  const c1 = await data.cancel_build({ deployment_id: dep.id, build_id: "bld-running" });
  assert.equal(await approve(c1.approval_id, adminId), "approved");
  assert.equal((await data.cancel_build({ deployment_id: dep.id, build_id: "bld-running", approval_id: c1.approval_id })).status, "executed");
  assert.deepEqual(calls.at(-1), ["cancelBuild", customer, dep.id, "bld-running"]);

  // 9) Eylem hatası: onay yanar, başarısızlık denetime yazılır
  const f1 = await data.redeploy_deployment({ deployment_id: dep.id });
  await approve(f1.approval_id, adminId);
  failNext = true;
  assert.equal(await refusal(() => data.redeploy_deployment({ deployment_id: dep.id, approval_id: f1.approval_id })), "ACTION_FAILED");
  assert.equal((await row(f1.approval_id)).status, "used");
  const failed = await owner`SELECT detail FROM admin_audit WHERE action = 'DEPLOYMENT_DEPLOY' AND detail->>'result' = 'failed'`;
  assert.equal(failed.length, 1);

  // 10) Olmayan hedef ve bekleyen sınırı
  assert.equal(await refusal(() => data.redeploy_deployment({ deployment_id: crypto.randomUUID() })), "TARGET_NOT_FOUND");
  await owner`UPDATE admin_mcp_approvals SET status = 'denied' WHERE status = 'pending'`;
  for (let i = 0; i < 20; i++) await data.reply_ticket({ ticket_id: ticket.id, message: `m${i}` });
  assert.equal(await refusal(() => data.reply_ticket({ ticket_id: ticket.id, message: "one too many" })), "TOO_MANY_PENDING");

  // 11) send_upgrade_offer: uygunluk (findTarget + gönderim anı), tekilleştirme, adres sızıntısı yok
  await owner`UPDATE admin_mcp_approvals SET status = 'denied' WHERE status = 'pending'`;
  const mkc = async (tag, extra = {}) => {
    const email = `offer-${tag}-${crypto.randomUUID()}@example.test`;
    const [u] = await owner`INSERT INTO users (email, password, name, country, role, status, email_verified)
      VALUES (${email}, 'x', ${`Name${tag}`}, ${extra.country ?? "Turkey"}, 'user', ${extra.status ?? "ACTIVE"}, ${extra.verified ?? true}) RETURNING id`;
    created.users.push(u.id);
    const [free] = await owner`SELECT id FROM plans WHERE id = 'container-free'`;
    const [s] = await owner`INSERT INTO services(user_id, plan_id, unit_price, status, app_quota) VALUES (${u.id}, ${extra.plan ?? free.id}, 0, ${extra.serviceStatus ?? "ACTIVE"}, 1) RETURNING id`;
    const [d] = await owner`INSERT INTO deployments(user_id, service_id, name, status) VALUES (${u.id}, ${s.id}, ${`proj-${tag}`}, 'LIVE') RETURNING id`;
    return { id: u.id, email, serviceId: s.id, depId: d.id };
  };
  const ok1 = await mkc("ok1");
  const ok2 = await mkc("ok2", { country: "Germany" });
  const paid = await mkc("paid", { plan: "container-basic" });
  const optout = await mkc("optout");
  await owner`INSERT INTO newsletter_opt_outs (email) VALUES (${optout.email.toLowerCase()})`;
  const suspSvc = await mkc("suspsvc", { serviceStatus: "SUSPENDED" });
  const suspUser = await mkc("suspuser", { status: "SUSPENDED" });
  const abuse = await mkc("abuse");
  await owner`INSERT INTO abuse_signal_events (kind, rule_code, level, user_id, deployment_id) VALUES ('RUNTIME', 'TEST_RULE', 'warn', ${abuse.id}, ${abuse.depId})`;
  const quar = await mkc("quar");
  await owner`UPDATE deployments SET quarantined_at = now() WHERE id = ${quar.depId}`;
  const notice = await mkc("notice");
  await owner`INSERT INTO deployment_security_notices (deployment_id, owner_id, state) VALUES (${notice.depId}, ${notice.id}, 'INVESTIGATING')`;
  const unver = await mkc("unver", { verified: false });
  const already = await mkc("already");
  await owner`INSERT INTO upgrade_offer_sends (user_id, code) VALUES (${already.id}, 'TM40HZD7AM')`;
  const ids = [ok1, ok2, paid, optout, suspSvc, suspUser, abuse, quar, notice, unver, already].map((u) => u.id);

  const o1 = await data.send_upgrade_offer({ user_ids: ids });
  assert.equal(o1.status, "approval_required");
  assert.match(o1.summary, /to 2 free customers \(9 skipped: /);
  assert.ok(!JSON.stringify(o1).includes("@"), "adres yok");
  const [offerShown] = await sqlApp`SELECT * FROM admin_mcp_approval_get(${o1.approval_id}, ${adminId})`;
  assert.deepEqual(offerShown.payload.user_ids, [...ids].sort());
  assert.equal(offerShown.payload.code, "TM40HZD7AM");
  assert.equal(offerShown.payload.display.recipients.length, 2);
  assert.ok(offerShown.payload.display.recipients.every((r) => /^.{0,2}\*\*\*@example\.test$/.test(r.masked)));
  assert.deepEqual(offerShown.payload.display.recipients.map((r) => r.lang).sort(), ["de", "tr"]);
  assert.equal(offerShown.payload.display.skipped.suspended, 5, "askıdaki hizmet/kullanıcı, açık kötüye kullanım sinyali, karantina, güvenlik bildirimi");
  assert.deepEqual([offerShown.payload.display.skipped.paid, offerShown.payload.display.skipped.opted_out, offerShown.payload.display.skipped.not_verified, offerShown.payload.display.skipped.already_sent], [1, 1, 1, 1]);
  assert.match(offerShown.payload.display.preview.en.text, /Alex/);
  assert.match(offerShown.payload.display.preview.en.text, /Kurucu · Founder, DeployVera/);
  assert.equal(offerShown.payload.display.sender.from_name, "Alex Founder");
  assert.equal(offerShown.payload.display.sender.reply_to, offerShown.payload.display.sender.from);
  assert.match(offerShown.payload.display.preview.tr.subject, /teşekkür/);

  // Onay ile gönderim arasında ok2 askıya alınır: gönderim anında yeniden denetlenir
  assert.equal(await approve(o1.approval_id, adminId), "approved");
  await owner`UPDATE services SET status = 'SUSPENDED' WHERE id = ${ok2.serviceId}`;
  const sentRes = await data.send_upgrade_offer({ user_ids: ids, approval_id: o1.approval_id });
  assert.equal(sentRes.status, "executed");
  assert.deepEqual([sentRes.sent, sentRes.failed], [1, 0]);
  assert.equal(sentRes.skipped.suspended, 6);
  assert.ok(!JSON.stringify(sentRes).includes("@"));
  assert.deepEqual(offerMails.map((m) => m.userId), [ok1.id]);
  assert.equal(offerMails[0].lang, "tr");
  assert.equal(offerMails[0].project, "proj-ok1");
  assert.equal(offerMails[0].to, ok1.email);
  assert.equal(offerMails[0].wall, "apps", "1/1 uygulama kotası dolu");
  assert.equal((await owner`SELECT count(*)::int AS n FROM upgrade_offer_sends WHERE user_id = ANY(${ids})`)[0].n, 2);
  // İlk postanın Message-ID'si ve konusu, yanıt zinciri için saklanır
  const [stored1] = await owner`SELECT message_id, subject, followup_sent_at FROM upgrade_offer_sends WHERE user_id = ${ok1.id}`;
  assert.deepEqual([stored1.message_id, stored1.subject, stored1.followup_sent_at], [`<${ok1.id}@mail.test>`, "S-tr-proj-ok1", null]);
  assert.equal(offerMails[0].stage ?? "initial", "initial");
  const [offerAudit] = await owner`SELECT * FROM admin_audit WHERE action = 'UPGRADE_OFFER_SEND' AND detail->>'approval_id' = ${o1.approval_id}`;
  assert.equal(offerAudit.target_type, "upgrade_offer");
  assert.deepEqual([offerAudit.detail.sent, offerAudit.detail.failed, offerAudit.detail.requested], [1, 0, ids.length]);
  assert.ok(!JSON.stringify(offerAudit.detail).includes("@"));

  // Aynı kimlikler yeniden: gönderilen artık "already_sent", kalan uygun kimse yok
  assert.equal(await refusal(() => data.send_upgrade_offer({ user_ids: [ok1.id, paid.id] })), "ACTION_NOT_POSSIBLE");
  // Gönderim hatası: kayıt KALIR (iki kez gönderilmez), failed sayılır, hata metni sızmaz
  const flaky = await mkc("flaky");
  offerFailUser = flaky.id;
  const o2 = await data.send_upgrade_offer({ user_ids: [flaky.id] });
  await approve(o2.approval_id, adminId);
  const failRes = await data.send_upgrade_offer({ user_ids: [flaky.id], approval_id: o2.approval_id });
  assert.deepEqual([failRes.sent, failRes.failed], [0, 1]);
  assert.ok(!JSON.stringify(failRes).includes("someone@"));
  assert.equal((await owner`SELECT count(*)::int AS n FROM upgrade_offer_sends WHERE user_id = ${flaky.id}`)[0].n, 1);
  // Sunucu reddi (ör. gönderen izni): ilk alıcıda durulur, kayıtlar silinir, kalanlar denenmez
  const rj1 = await mkc("rej1"), rj2 = await mkc("rej2");
  offerRejectAll = true;
  const before = offerMails.length;
  const o3 = await data.send_upgrade_offer({ user_ids: [rj1.id, rj2.id] });
  await approve(o3.approval_id, adminId);
  const rejRes = await data.send_upgrade_offer({ user_ids: [rj1.id, rj2.id], approval_id: o3.approval_id });
  offerRejectAll = false;
  assert.deepEqual([rejRes.sent, rejRes.failed, rejRes.skipped.rejected, rejRes.skipped.not_attempted], [0, 0, 1, 1]);
  assert.equal(offerMails.length - before, 1, "ilk retten sonra durulur");
  assert.equal((await owner`SELECT count(*)::int AS n FROM upgrade_offer_sends WHERE user_id = ANY(${[rj1.id, rj2.id]})`)[0].n, 0);
  // Kupon kapalıysa onay bile açılmaz
  process.env.UPGRADE_DISCOUNT_ACTIVE = "false";
  assert.equal(await refusal(() => data.send_upgrade_offer({ user_ids: [ok1.id] })), "ACTION_NOT_POSSIBLE");
  delete process.env.UPGRADE_DISCOUNT_ACTIVE;

  // 12) send_upgrade_offer stage "followup": uygunluk, kupon sürümü, zincirleme, tek seferlik ayırma, geri alma
  await owner`UPDATE admin_mcp_approvals SET status = 'denied' WHERE status = 'pending'`;
  const seed = (u, { hoursAgo = 80, messageId = `<first-${u.id}@mail.test>`, subject = `First subject ${u.id.slice(0, 4)}`, done = false } = {}) => owner`
    INSERT INTO upgrade_offer_sends (user_id, code, sent_at, message_id, subject, followup_sent_at)
    VALUES (${u.id}, 'TM40HZD7AM', now() - make_interval(hours => ${hoursAgo}), ${messageId}, ${subject}, ${done ? new Date() : null})`;
  const fu1 = await mkc("fu1"); await seed(fu1);
  const f2 = await mkc("f2", { country: "Germany" }); await seed(f2, { messageId: null, subject: null });
  const noInit = await mkc("noinit");
  const soon = await mkc("soon"); await seed(soon, { hoursAgo: 10 });
  const fPaid = await mkc("fpaid", { plan: "container-basic" }); await seed(fPaid);
  const fOrdered = await mkc("fordered", { plan: "container-basic", serviceStatus: "PENDING" }); await seed(fOrdered);
  const fSusp = await mkc("fsusp", { serviceStatus: "SUSPENDED" }); await seed(fSusp);
  const fDone = await mkc("fdone"); await seed(fDone, { done: true });
  const fOpt = await mkc("fopt"); await seed(fOpt);
  await owner`INSERT INTO newsletter_opt_outs (email) VALUES (${fOpt.email.toLowerCase()})`;
  const fids = [fu1, f2, noInit, soon, fPaid, fOrdered, fSusp, fDone, fOpt].map((u) => u.id);

  // initial aşaması, ilk postası gitmiş kişiler için hâlâ "already_sent" der (davranış değişmedi)
  assert.equal(await refusal(() => data.send_upgrade_offer({ user_ids: [fu1.id, soon.id] })), "ACTION_NOT_POSSIBLE");

  const w1 = await data.send_upgrade_offer({ user_ids: fids, stage: "followup" });
  assert.equal(w1.status, "approval_required");
  assert.match(w1.summary, /^Send the follow-up of the lifetime Starter offer to 2 customers \(7 skipped: /);
  for (const part of ["1 no initial", "1 too soon", "2 ordered or paid", "1 suspended", "1 already followed up", "1 opted out"]) assert.ok(w1.summary.includes(part), `${part} :: ${w1.summary}`);
  assert.ok(!JSON.stringify(w1).includes("@"), "adres yok");
  const [fShown] = await sqlApp`SELECT * FROM admin_mcp_approval_get(${w1.approval_id}, ${adminId})`;
  assert.equal(fShown.payload.stage, "followup");
  assert.match((await row(w1.approval_id)).target_id, /^upgrade-followup:[0-9a-f]{16}$/);
  const fd = fShown.payload.display;
  assert.equal(fd.variant, "offer");
  assert.equal(fd.recipients.length, 2);
  assert.deepEqual([fd.skipped.no_initial, fd.skipped.too_soon, fd.skipped.paid, fd.skipped.suspended, fd.skipped.already_followed_up, fd.skipped.opted_out], [1, 1, 2, 1, 1, 1]);
  assert.match(fd.preview.en.subject, /^Re: \[project\] on DeployVera: a thank-you from Alex$/);
  assert.match(fd.preview.tr.subject, /^Re: /);
  assert.match(fd.preview.en.text, /last email you'll get from me about this offer/);
  assert.match(fd.preview.en.text, /discount=TM40HZD7AM/);
  assert.equal(fd.sender.reply_to, fd.sender.from);

  // Onay ile gönderim arasında: soon 72 saati doldurur (uygun olur), f2 askıya alınır (atlanır): gönderim anında yeniden denetlenir
  assert.equal(await approve(w1.approval_id, adminId), "approved");
  await owner`UPDATE upgrade_offer_sends SET sent_at = now() - interval '73 hours' WHERE user_id = ${soon.id}`;
  await owner`UPDATE services SET status = 'SUSPENDED' WHERE id = ${f2.serviceId}`;
  const mailsBefore = offerMails.length;
  const wRes = await data.send_upgrade_offer({ user_ids: fids, stage: "followup", approval_id: w1.approval_id });
  assert.equal(wRes.status, "executed");
  assert.deepEqual([wRes.sent, wRes.failed], [2, 0], JSON.stringify(wRes));
  assert.deepEqual([wRes.skipped.no_initial, wRes.skipped.paid, wRes.skipped.suspended, wRes.skipped.already_followed_up, wRes.skipped.opted_out, wRes.skipped.too_soon], [1, 2, 2, 1, 1, undefined]);
  assert.ok(!JSON.stringify(wRes).includes("@"));
  const sentNow = offerMails.slice(mailsBefore);
  assert.deepEqual(sentNow.map((m) => m.userId).sort(), [fu1.id, soon.id].sort());
  const m1 = sentNow.find((m) => m.userId === fu1.id);
  // zincirleme: gönderene saklı Message-ID ve konu verilir (mailer In-Reply-To/References ve "Re: " ekler)
  assert.deepEqual([m1.stage, m1.initialMessageId, m1.initialSubject], ["followup", `<first-${fu1.id}@mail.test>`, `First subject ${fu1.id.slice(0, 4)}`]);
  assert.equal(m1.offer.active, true);
  const fRows = await owner`SELECT user_id, followup_sent_at, followup_approval_id, message_id FROM upgrade_offer_sends WHERE user_id = ANY(${[fu1.id, soon.id, f2.id]})`;
  const byId = Object.fromEntries(fRows.map((r) => [r.user_id, r]));
  assert.ok(byId[fu1.id].followup_sent_at && byId[soon.id].followup_sent_at);
  assert.equal(byId[fu1.id].followup_approval_id, w1.approval_id);
  assert.equal(byId[f2.id].followup_sent_at, null, "askıya alınan kişi için ayırma yapılmadı");
  const [fAudit] = await owner`SELECT * FROM admin_audit WHERE action = 'UPGRADE_OFFER_SEND' AND detail->>'approval_id' = ${w1.approval_id}`;
  assert.deepEqual([fAudit.detail.stage, fAudit.detail.sent, fAudit.detail.requested], ["followup", 2, fids.length]);
  assert.equal(await refusal(() => data.send_upgrade_offer({ user_ids: fids, stage: "followup", approval_id: w1.approval_id })), "ACTION_NOT_POSSIBLE", "kimse uygun kalmadı: ikinci ek posta yok, onay da yeniden kullanılamaz");

  // İkinci ek posta yok: aynı kişiler yeniden istenirse "already_followed_up", uygun kimse kalmaz
  assert.equal(await refusal(() => data.send_upgrade_offer({ user_ids: [fu1.id, soon.id], stage: "followup" })), "ACTION_NOT_POSSIBLE");
  // Eşzamanlı iki ayrı onay aynı kişiye: yalnız biri gönderir (koşullu UPDATE ... RETURNING)
  const rc = await mkc("race"); await seed(rc);
  const rx1 = await mkc("rx1"); await seed(rx1);
  const rx2 = await mkc("rx2"); await seed(rx2);
  const wa = await data.send_upgrade_offer({ user_ids: [rc.id, rx1.id], stage: "followup" });
  const wb = await data.send_upgrade_offer({ user_ids: [rc.id, rx2.id], stage: "followup" });
  assert.notEqual(wa.approval_id, wb.approval_id);
  await approve(wa.approval_id, adminId); await approve(wb.approval_id, adminId);
  const before2 = offerMails.length;
  const both = await Promise.all([
    data.send_upgrade_offer({ user_ids: [rc.id, rx1.id], stage: "followup", approval_id: wa.approval_id }),
    data.send_upgrade_offer({ user_ids: [rc.id, rx2.id], stage: "followup", approval_id: wb.approval_id }),
  ]);
  assert.equal(offerMails.slice(before2).filter((m) => m.userId === rc.id).length, 1, "yarışta aynı kişiye tek ek posta");
  assert.equal(offerMails.length - before2, 3);
  assert.equal(both[0].sent + both[1].sent, 3);

  // Kupon kapalı: ek posta reddedilmez, "kullanıldı" sürümü önizlenir ve gönderilir
  const cu1 = await mkc("coff1"); await seed(cu1);
  const cu2 = await mkc("coff2"); await seed(cu2);
  process.env.UPGRADE_DISCOUNT_ACTIVE = "false";
  assert.equal(await refusal(() => data.send_upgrade_offer({ user_ids: [cu1.id] })), "ACTION_NOT_POSSIBLE", "initial hâlâ reddedilir");
  const cof = await data.send_upgrade_offer({ user_ids: [cu1.id, cu2.id], stage: "followup" });
  assert.equal(cof.status, "approval_required");
  assert.match(cof.summary, /coupon used up/);
  const [coShown] = await sqlApp`SELECT * FROM admin_mcp_approval_get(${cof.approval_id}, ${adminId})`;
  assert.equal(coShown.payload.code, "");
  assert.equal(coShown.payload.display.variant, "used_up");
  assert.doesNotMatch(coShown.payload.display.preview.en.text, /discount=|TM40HZD7AM|https:\/\/deployvera\.com\/clientarea\/order/);
  assert.match(coShown.payload.display.preview.en.text, /The launch discount has been claimed/);
  assert.match(coShown.payload.display.preview.tr.subject, /^Re: /);
  await approve(cof.approval_id, adminId);
  const before3 = offerMails.length;
  const coRes = await data.send_upgrade_offer({ user_ids: [cu1.id, cu2.id], stage: "followup", approval_id: cof.approval_id });
  assert.deepEqual([coRes.sent, coRes.failed], [2, 0]);
  assert.ok(offerMails.slice(before3).every((m) => m.stage === "followup" && m.offer.active === false), "kullanıldı sürümü: kupon etkin değil");
  // Kupon açıkken alınan onay, kupon kapandıktan sonra kullanılamaz (onaylanan metin ile giden metin aynı olmalı)
  delete process.env.UPGRADE_DISCOUNT_ACTIVE;
  const cu3 = await mkc("coff3"); await seed(cu3);
  const onReq = await data.send_upgrade_offer({ user_ids: [cu3.id], stage: "followup" });
  assert.equal((await sqlApp`SELECT * FROM admin_mcp_approval_get(${onReq.approval_id}, ${adminId})`)[0].payload.display.variant, "offer");
  await approve(onReq.approval_id, adminId);
  process.env.UPGRADE_DISCOUNT_ACTIVE = "false";
  assert.equal(await refusal(() => data.send_upgrade_offer({ user_ids: [cu3.id], stage: "followup", approval_id: onReq.approval_id })), "APPROVAL_MISMATCH");
  delete process.env.UPGRADE_DISCOUNT_ACTIVE;
  assert.equal((await owner`SELECT followup_sent_at FROM upgrade_offer_sends WHERE user_id = ${cu3.id}`)[0].followup_sent_at, null);

  // Kesin gönderilmeyenler: ayırma geri alınır (bastırılmış), sonra yeniden denenebilir
  const s1 = await mkc("fsup"); await seed(s1);
  offerOutcome = "suppressed";
  const fsw = await data.send_upgrade_offer({ user_ids: [s1.id], stage: "followup" });
  await approve(fsw.approval_id, adminId);
  const fswRes = await data.send_upgrade_offer({ user_ids: [s1.id], stage: "followup", approval_id: fsw.approval_id });
  offerOutcome = null;
  assert.deepEqual([fswRes.sent, fswRes.failed, fswRes.skipped.suspended, fswRes.skipped.suppressed], [0, 0, undefined, 1]);
  assert.deepEqual(Object.values((await owner`SELECT followup_sent_at, followup_approval_id FROM upgrade_offer_sends WHERE user_id = ${s1.id}`)[0]), [null, null]);
  // SMTP reddi: ilk alıcıda durulur, kayıtlar geri alınır, kalanlar denenmez
  const frj1 = await mkc("frej1"), frj2 = await mkc("frej2"); await seed(frj1); await seed(frj2);
  offerRejectAll = true;
  const before4 = offerMails.length;
  const frw = await data.send_upgrade_offer({ user_ids: [frj1.id, frj2.id], stage: "followup" });
  await approve(frw.approval_id, adminId);
  const frwRes = await data.send_upgrade_offer({ user_ids: [frj1.id, frj2.id], stage: "followup", approval_id: frw.approval_id });
  offerRejectAll = false;
  assert.deepEqual([frwRes.sent, frwRes.failed, frwRes.skipped.rejected, frwRes.skipped.not_attempted], [0, 0, 1, 1]);
  assert.equal(offerMails.length - before4, 1);
  assert.equal((await owner`SELECT count(*)::int AS n FROM upgrade_offer_sends WHERE user_id = ANY(${[frj1.id, frj2.id]}) AND followup_sent_at IS NOT NULL`)[0].n, 0);
  // Belirsiz hata (posta çıkmış olabilir): ayırma KALIR, ikinci ek posta gitmez
  const ffl = await mkc("fflaky"); await seed(ffl);
  offerFailUser = ffl.id;
  const ffw = await data.send_upgrade_offer({ user_ids: [ffl.id], stage: "followup" });
  await approve(ffw.approval_id, adminId);
  const ffwRes = await data.send_upgrade_offer({ user_ids: [ffl.id], stage: "followup", approval_id: ffw.approval_id });
  offerFailUser = null;
  assert.deepEqual([ffwRes.sent, ffwRes.failed], [0, 1]);
  assert.ok((await owner`SELECT followup_sent_at FROM upgrade_offer_sends WHERE user_id = ${ffl.id}`)[0].followup_sent_at);
  assert.equal(await refusal(() => data.send_upgrade_offer({ user_ids: [ffl.id], stage: "followup" })), "ACTION_NOT_POSSIBLE");
  await owner`DELETE FROM newsletter_opt_outs WHERE email LIKE 'offer-fopt-%'`;

  // 13) send_error_tracking_announcement: kitle (ücretli + canlı deneme; ücretsiz/süresi dolmuş deneme/askı/çıkış/doğrulanmamış/duyurulmuş dışlanır),
  //     kullanıcı başına tek posta, tekilleştirme, yeniden çalıştırma güvenli, adres sızıntısı yok
  await owner`UPDATE admin_mcp_approvals SET status = 'denied' WHERE status = 'pending'`;
  const mka = async (tag, { unit = 10, plan = "container-basic", trial = false, endsAt = null, userStatus = "ACTIVE", verified = true } = {}) => {
    const email = `ann-${tag}-${crypto.randomUUID()}@example.test`;
    const [u] = await owner`INSERT INTO users (email, password, name, country, role, status, email_verified)
      VALUES (${email}, 'x', ${`N${tag}`}, 'Germany', 'user', ${userStatus}, ${verified}) RETURNING id`;
    created.users.push(u.id);
    const [sv] = await owner`INSERT INTO services(user_id, plan_id, unit_price, status, app_quota, is_trial, period_ends_at)
      VALUES (${u.id}, ${plan}, ${unit}, 'ACTIVE', 1, ${trial}, ${endsAt}) RETURNING id`;
    return { id: u.id, email, serviceId: sv.id };
  };
  const day = 86400000;
  const annPaid = await mka("paid");
  await owner`INSERT INTO services(user_id, plan_id, unit_price, status, app_quota) VALUES (${annPaid.id}, 'container-basic', 10, 'ACTIVE', 1)`; // ikinci hizmet: yine tek posta
  const annTrial = await mka("trial", { unit: 0, trial: true, endsAt: new Date(Date.now() + 5 * day) });
  const annExpired = await mka("expired", { unit: 0, trial: true, endsAt: new Date(Date.now() - day) });
  const annFree = await mka("free", { unit: 0, plan: "container-free" });
  const annSusp = await mka("susp", { userStatus: "SUSPENDED" });
  const annOpt = await mka("opt");
  await owner`INSERT INTO newsletter_opt_outs (email) VALUES (${annOpt.email.toLowerCase()})`;
  const annUnver = await mka("unver", { verified: false });
  const annDone = await mka("done");
  await owner`INSERT INTO feature_announcements (user_id, key) VALUES (${annDone.id}, 'error-tracking-2026-12')`;
  const wantIn = [annPaid.id, annTrial.id];
  const wantOut = [annExpired.id, annFree.id, annSusp.id, annOpt.id, annUnver.id, annDone.id];

  const n1 = await data.send_error_tracking_announcement({});
  assert.equal(n1.status, "approval_required");
  assert.ok(!JSON.stringify(n1).includes("@"), "adres yok");
  const [annShown] = await sqlApp`SELECT * FROM admin_mcp_approval_get(${n1.approval_id}, ${adminId})`;
  assert.match(annShown.target_id, /^error-tracking-announcement:[0-9a-f]{16}$/);
  for (const id of wantIn) assert.ok(annShown.payload.user_ids.includes(id), "uygun kullanıcı kitlede");
  for (const id of wantOut) assert.ok(!annShown.payload.user_ids.includes(id), "uygun olmayan kullanıcı kitlede değil");
  assert.equal(annShown.payload.user_ids.filter((id) => id === annPaid.id).length, 1, "birden çok hizmet = tek satır");
  assert.equal(annShown.payload.display.count, annShown.payload.user_ids.length);
  assert.ok(annShown.payload.display.recipients.every((r) => /^.{0,2}\*\*\*@/.test(r.masked)));
  assert.deepEqual(Object.keys(annShown.payload.display.preview).sort(), ["de", "en", "fr", "tr", "zh"]);
  assert.equal(await approve(n1.approval_id, adminId), "approved");
  // Onaydan sonra bir müşteri bülten çıkışı yapar: kitle değişir, onay artık eşleşmez (yeni onay gerekir), kimseye posta gitmez
  await owner`INSERT INTO newsletter_opt_outs (email) VALUES (${annTrial.email.toLowerCase()})`;
  const mailsBeforeMismatch = announceMails.length;
  assert.equal(await refusal(() => data.send_error_tracking_announcement({ approval_id: n1.approval_id })), "APPROVAL_MISMATCH");
  assert.equal(announceMails.length, mailsBeforeMismatch, "uyumsuz onayla posta gitmez");
  // Yeni kitle için taze onay: çıkış yapan kitlede yok, gönderim başarılı
  const n1b = await data.send_error_tracking_announcement({});
  assert.equal(n1b.status, "approval_required");
  assert.notEqual(n1b.approval_id, n1.approval_id);
  const [annShown2] = await sqlApp`SELECT * FROM admin_mcp_approval_get(${n1b.approval_id}, ${adminId})`;
  assert.ok(!annShown2.payload.user_ids.includes(annTrial.id), "çıkış yapan yeni kitlede değil");
  assert.ok(annShown2.payload.user_ids.includes(annPaid.id));
  assert.equal(await approve(n1b.approval_id, adminId), "approved");
  const nRes = await data.send_error_tracking_announcement({ approval_id: n1b.approval_id });
  assert.equal(nRes.status, "executed");
  assert.ok(!JSON.stringify(nRes).includes("@"));
  const mine = (id) => announceMails.filter((m) => m.userId === id);
  assert.equal(mine(annPaid.id).length, 1, "kullanıcı başına tek posta");
  assert.equal(mine(annTrial.id).length, 0, "onaydan sonra çıkış yapan atlanır");
  for (const id of wantOut) assert.equal(mine(id).length, 0);
  assert.equal(mine(annPaid.id)[0].key, "error-tracking-2026-12");
  assert.equal((await owner`SELECT count(*)::int AS n FROM feature_announcements WHERE user_id = ${annPaid.id}`)[0].n, 1);
  const [annAudit] = await owner`SELECT * FROM admin_audit WHERE action = 'FEATURE_ANNOUNCEMENT_SEND' AND detail->>'approval_id' = ${n1b.approval_id}`;
  assert.equal(annAudit.target_type, "feature_announcement");
  assert.ok(!JSON.stringify(annAudit.detail).includes("@"));
  // Yeniden çalıştırma: duyurulan tekrar gitmez
  const annBefore = announceMails.length;
  const n2 = await data.send_error_tracking_announcement({}).catch((e) => e);
  if (n2.status === "approval_required") {
    await approve(n2.approval_id, adminId);
    await data.send_error_tracking_announcement({ approval_id: n2.approval_id });
  } else assert.equal(n2.code, "ACTION_NOT_POSSIBLE");
  assert.equal(mine(annPaid.id).length, 1, "ikinci çalıştırma aynı kişiye posta bırakmaz");
  assert.ok(announceMails.length >= annBefore);
  await owner`DELETE FROM newsletter_opt_outs WHERE email LIKE 'ann-%'`;

  // Sabit CHECK listesi yeni eylemi kabul eder, bilinmeyeni etmez
  await assert.rejects(() => owner`INSERT INTO admin_mcp_approvals (id, action, target_id, payload_hash, summary, expires_at)
    VALUES (${`apr_admin_${"x".repeat(24)}`}, 'drop_db', 't', ${"0".repeat(64)}, 's', now())`, /admin_mcp_approvals_action_check/);

  console.log("✓ admin MCP approvals: lifecycle, race, expiry, mismatch, RLS, audit");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await owner`DELETE FROM abuse_signal_events WHERE rule_code = 'TEST_RULE'`;
  await owner`DELETE FROM newsletter_opt_outs WHERE email LIKE 'offer-optout-%' OR email LIKE 'ann-%'`;
  await owner`DELETE FROM admin_mcp_approvals`;
  await owner`DELETE FROM admin_audit WHERE admin_id = ANY(${created.users})`;
  await owner`DELETE FROM users WHERE id = ANY(${created.users})`;
  await sqlApp.end({ timeout: 2 });
  await owner.end({ timeout: 2 });
  process.exit(process.exitCode ?? 0);
}
