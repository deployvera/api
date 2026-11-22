import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";
import { DISPOSABLE_DOMAINS } from "../config/disposable-domains.js";
const env = process.env;
if (env.NODE_ENV !== "test" || env.DB_HOST !== "127.0.0.1") throw Error("Disposable local test database required");
const common = { host: env.DB_HOST, port: Number(env.DB_PORT), database: env.DB_NAME, onnotice: () => {} };
const owner = postgres({ ...common, username: env.DB_OWNER_USER, password: env.DB_OWNER_PASSWORD });
const app = postgres({ ...common, username: env.DB_USER, password: env.DB_PASSWORD });
const tag = crypto.randomUUID().slice(0, 6);
const ids = [];
const ips = [];
const DOMAINS = [...DISPOSABLE_DOMAINS];
const report = async (admin) => (await app`SELECT admin_growth_report(${admin}::uuid, 30, ${app.array(DOMAINS, 1009)}::text[]) AS r`)[0].r;
const delta = (a, b, path) => path.split(".").reduce((o, k) => o?.[k], b) - path.split(".").reduce((o, k) => o?.[k], a);
const reasonN = (r, code) => r.signups.reasons.find((x) => x.code === code)?.users ?? 0;
const sigN = (r, code) => r.visitors.signals.find((x) => x.code === code)?.ips ?? 0;
const chN = (r, ch, f) => r.channels.find((x) => x.channel === ch)?.[f] ?? 0;

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
async function visitor(ip, { ua = CHROME, cc = "DE", pv = 3, api = 5, paths = ["/", "/tr/pricing"], isp = null, userId = null } = {}) {
  ips.push(ip);
  await owner`INSERT INTO visitor_ip_profiles(ip,user_id,country_code,isp,landing_path,visited_paths,page_views,api_requests,last_user_agent)
    VALUES(${ip},${userId},${cc},${isp},${paths[0] ?? null},${paths},${pv},${api},${ua})`;
}
async function hits(ip, list, ua = CHROME, n = 1) {
  for (const path of list) await owner`INSERT INTO geo_traffic_log(ip,method,path,status_code,user_agent) SELECT ${ip},'GET',${path},200,${ua} FROM generate_series(1,${n})`;
}
async function user(label, { email, verified = true, signupIp = null, role = "user", live = false, custom = false, paid = false, quota = 1 } = {}) {
  const [u] = await owner`INSERT INTO users(email,password,name,role,status,email_verified,signup_ip)
    VALUES(${email ?? `${label}-${tag}@${label}-${tag}.dev`},'x',${label},${role},'ACTIVE',${verified},${signupIp}) RETURNING id`;
  ids.push(u.id);
  if (live || paid) {
    const [s] = await owner`INSERT INTO services(user_id,plan_id,status,unit_price,app_quota,memory_mb) VALUES(${u.id},${paid ? "container-basic" : "container-free"},'ACTIVE',${paid ? 190 : 0},${quota},512) RETURNING id`;
    await owner`INSERT INTO deployments(service_id,user_id,name,repo_url,branch,port,status,custom_domain) VALUES(${s.id},${u.id},${`${label}-app`},'https://github.com/x/y','main',3000,'LIVE',${custom ? `${label}-${tag}.cust.dev` : null})`;
  }
  return u.id;
}

try {
  const admin = await user("adm", { role: "admin" });
  const plain = await user("plain");
  await assert.rejects(app`SELECT admin_growth_report(${plain}::uuid, 30, ${app.array(DOMAINS, 1009)}::text[])`, /administrator required/);
  await assert.rejects(app`SELECT * FROM analytics_visitor_classes(now() - interval '1 day')`, /permission denied/);
  await assert.rejects(app`SELECT analytics_is_bot_ua('x')`, /permission denied/);
  await assert.rejects(app`SELECT count(*) FROM visitor_ip_profiles`, /permission denied/);
  await assert.rejects(app`SELECT admin_measurement_status(${plain}::uuid, 'v')`, /administrator required/);

  const before = await report(admin);

  // --- Sentetik ziyaretçiler (TEST-NET aralığı) ---
  const humans = ["203.0.113.11", "203.0.113.12", "203.0.113.13", "203.0.113.14", "203.0.113.15"];
  for (const ip of humans) { await visitor(ip); await hits(ip, ["/api/plans", "/api/me"]); }
  const botUa = ["203.0.113.21", "203.0.113.22", "203.0.113.23"];
  const UAS = ["Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "Mozilla/5.0 (compatible; AhrefsBot/7.0)", "curl/8.4.0"];
  for (const [i, ip] of botUa.entries()) { await visitor(ip, { ua: UAS[i] }); await hits(ip, ["/api/plans"], UAS[i]); }
  const crawlOnly = "203.0.113.31";
  await visitor(crawlOnly, { ua: null, pv: 1, api: 4, paths: ["/robots.txt"] });
  await hits(crawlOnly, ["/robots.txt", "/sitemap.xml", "/.env", "/wp-login.php"], null);
  const apiOnly = "203.0.113.41";
  await visitor(apiOnly, { pv: 0, api: 50, paths: ["/api/plans", "/api/status"] });
  await hits(apiOnly, ["/api/plans", "/api/status"]);
  const rate = "203.0.113.51";
  await visitor(rate, { pv: 2, api: 5, paths: ["/", "/tr"] });
  await hits(rate, ["/api/plans"], CHROME, 1100);
  const unknownSingle = "203.0.113.61";
  await visitor(unknownSingle, { cc: null, pv: 1, api: 0, paths: ["/"] });
  const dc = "203.0.113.71";
  await visitor(dc, { pv: 1, api: 1, paths: ["/"], isp: "Hetzner Online GmbH" });
  const linkedIp = "203.0.113.81";
  const linkedUser = await user("linked");
  await visitor(linkedIp, { ua: "curl/8.4.0", pv: 0, api: 9, paths: ["/api/me"], userId: linkedUser });

  // --- Sentetik kayıtlar ---
  const q1 = await user("q1", { live: true });
  const q2 = await user("q2", { live: true, custom: true });
  const q3 = await user("q3", { live: true, paid: true });
  const q4 = await user("q4"); // doğrulanmış, ilk dağıtım yok
  await user("unver", { verified: false });
  await user("disp", { email: `kisi-${tag}@mailto.plus` });
  await user("dispsub", { email: `kisi-${tag}@x.heartsea.tech` });
  for (let i = 0; i < 3; i++) await user(`sub${i}`, { signupIp: `198.51.100.${10 + i}` });
  for (let i = 0; i < 3; i++) await user(`bulk${i}`, { email: `u${i}-${tag}@bulk-${tag}.dev` });
  await user("tst", { email: `qa-${tag}@example.com` });
  const abused = await user("abused");
  await owner`INSERT INTO abuse_signal_events(kind,rule_code,level,user_id) VALUES('RUNTIME','ABUSE_SCAN_TOOL_USE','warn',${abused})`;
  await owner`INSERT INTO marketing_attributions(user_id,source,medium) VALUES(${q1},'twitter','social'),(${q2},NULL,NULL),(${q3},NULL,NULL)`;
  await owner`UPDATE marketing_attributions SET referrer_host='claude.ai' WHERE user_id=${q2}`;
  await owner`UPDATE marketing_attributions SET source='linkedin' WHERE user_id=${q3}`;

  const after = await report(admin);

  // Ziyaretçi: 5 gerçek + 1 (kayıtlı bağlı, bot sayılmaz) = 6 gerçek; 3 UA + crawl + api + rate + unknown + dc = 8 dışlanan
  assert.equal(delta(before, after, "visitors.rawUniqueIps"), 14);
  assert.equal(delta(before, after, "visitors.estimatedRealIps"), 6);
  assert.equal(delta(before, after, "visitors.excludedIps"), 8);
  assert.equal(delta(before, after, "visitors.rawUniqueIps") - delta(before, after, "visitors.excludedIps"), delta(before, after, "visitors.estimatedRealIps"));
  assert.equal(sigN(after, "BOT_UA") - sigN(before, "BOT_UA"), 3);
  assert.equal(sigN(after, "CRAWL_PATHS_ONLY") - sigN(before, "CRAWL_PATHS_ONLY"), 1);
  assert.equal(sigN(after, "API_ONLY") - sigN(before, "API_ONLY"), 1);
  assert.equal(sigN(after, "HIGH_RATE") - sigN(before, "HIGH_RATE"), 1);
  assert.equal(sigN(after, "UNKNOWN_SINGLE_PATH") - sigN(before, "UNKNOWN_SINGLE_PATH"), 1);
  assert.equal(sigN(after, "DATACENTER_NO_ENGAGEMENT") - sigN(before, "DATACENTER_NO_ENGAGEMENT"), 1);
  assert.ok(delta(before, after, "visitors.botRequests") >= 1100, "yüksek hızlı IP isteği bot isteği sayılır");

  // Kayıtlar (plain taban çizgisinde): q1-4 + linked + unver + disp + dispsub + 3 sub + 3 bulk + tst + abused = 16 (admin hariç)
  assert.equal(delta(before, after, "signups.total"), 16);
  assert.equal(reasonN(after, "EMAIL_UNVERIFIED") - reasonN(before, "EMAIL_UNVERIFIED"), 1);
  assert.equal(reasonN(after, "DISPOSABLE_EMAIL") - reasonN(before, "DISPOSABLE_EMAIL"), 2, "alt alan adı dahil");
  assert.equal(reasonN(after, "SAME_SUBNET_3PLUS") - reasonN(before, "SAME_SUBNET_3PLUS"), 3);
  assert.equal(reasonN(after, "BULK_EMAIL_DOMAIN") - reasonN(before, "BULK_EMAIL_DOMAIN"), 3);
  assert.equal(reasonN(after, "ABUSE_SIGNAL") - reasonN(before, "ABUSE_SIGNAL"), 1);
  assert.equal(reasonN(after, "TEST_ACCOUNT") - reasonN(before, "TEST_ACCOUNT"), 1);
  // işaretli: unver, disp, dispsub, sub0-2, bulk0-2, tst, abused = 11 ; kaliteli = 16 - 11 = 5 (q1-4, linked)
  assert.equal(delta(before, after, "signups.flagged"), 11);
  assert.equal(delta(before, after, "signups.quality"), 5);
  assert.equal(delta(before, after, "signups.total"), delta(before, after, "signups.flagged") + delta(before, after, "signups.quality"));
  assert.equal(delta(before, after, "signups.verified"), 15);

  // Huni (kaliteli kayıt tabanlı)
  assert.equal(delta(before, after, "funnelCounts.activated"), 3);
  assert.equal(delta(before, after, "funnelCounts.limitOrDomain"), 3, "q1/q3 kota 1/1 dolu, q2 özel alan");
  assert.equal(delta(before, after, "funnelCounts.paid"), 1);
  assert.equal(delta(before, after, "funnelCounts.realVisitors"), 6);

  // Kaynak kovaları
  assert.equal(chN(after, "x", "signups") - chN(before, "x", "signups"), 1);
  assert.equal(chN(after, "mcp_directory", "signups") - chN(before, "mcp_directory", "signups"), 1);
  assert.equal(chN(after, "linkedin", "paid") - chN(before, "linkedin", "paid"), 1);
  assert.equal(chN(after, "unknown", "signups") - chN(before, "unknown", "signups"), 13, "atıf satırı olmayan kayıtlar bilinmeyen");

  // Ölçüm durumu (yönetici) çalışır ve olay yokken boş döner
  const [{ s }] = await app`SELECT admin_measurement_status(${admin}::uuid, 'measurement-test') AS s`;
  assert.equal(s.policyVersion, "measurement-test");
  assert.equal(typeof s.events, "number");

  // Ham → gerçek dönüşüm örneği (log çıktısı)
  const rawIps = delta(before, after, "visitors.rawUniqueIps"), realIps = delta(before, after, "visitors.estimatedRealIps"), verified = delta(before, after, "signups.verified"), quality = delta(before, after, "signups.quality");
  console.log(`örnek: ham IP ${rawIps} / gerçek IP ${realIps}; doğrulanmış kayıt ${verified}; ham oran %${(verified / rawIps * 100).toFixed(1)} -> gerçek oran %${(verified / realIps * 100).toFixed(1)}; kaliteli/gerçek %${(quality / realIps * 100).toFixed(1)}`);
  console.log("PASS: analytics growth SQL (hosting_app role): bot signals, quality flags, funnel, channels, grants");
} finally {
  await owner`DELETE FROM geo_traffic_log WHERE ip = ANY(${ips})`;
  await owner`DELETE FROM visitor_ip_profiles WHERE ip = ANY(${ips})`;
  for (const id of ids) await owner`DELETE FROM abuse_signal_events WHERE user_id=${id}`;
  for (const id of ids) await owner`DELETE FROM users WHERE id=${id}`;
  await owner.end(); await app.end();
}
