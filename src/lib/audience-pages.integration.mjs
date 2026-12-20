import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";
const env = process.env;
if (env.NODE_ENV !== "test" || env.DB_HOST !== "127.0.0.1") throw Error("Disposable local test database required");
const common = { host: env.DB_HOST, port: Number(env.DB_PORT), database: env.DB_NAME, onnotice: () => {} };
const owner = postgres({ ...common, username: env.DB_OWNER_USER, password: env.DB_OWNER_PASSWORD });
const app = postgres({ ...common, username: env.DB_USER, password: env.DB_PASSWORD });
const tag = crypto.randomUUID().slice(0, 6);
const ips = [];
const ids = [];
const report = async (admin) => (await app`SELECT admin_audience_report(${admin}::uuid, 30) AS r`)[0].r.visitorDemand;
const group = (demand, key) => demand.pageGroups.find((g) => g.page_group === key)?.unregistered_ips ?? 0;
async function visitor(ip, paths, { pv = paths.length } = {}) {
  ips.push(ip);
  await owner`INSERT INTO visitor_ip_profiles(ip,country_code,landing_path,visited_paths,page_views,api_requests,last_user_agent)
    VALUES(${ip},'DE',${paths[0]},${paths},${pv},0,'Mozilla/5.0 test')`;
}

try {
  const [admin] = await owner`INSERT INTO users(email,password,name,role,status,email_verified)
    VALUES(${`pages-adm-${tag}@pages-${tag}.dev`},'x','adm','admin','ACTIVE',true) RETURNING id`;
  ids.push(admin.id);

  // Kanal kovası: yapay zekâ asistanları ayrı, claude.ai MCP/Claude dizininde kalır, benzer görünenler "diğer yönlendiren".
  const channel = async (source, medium, host, hasRow = true) => (await owner`SELECT analytics_channel(${source}, ${medium}, ${host}, ${hasRow}) AS c`)[0].c;
  for (const [args, expected] of [
    [["l.meta.ai", null, null], "ai_assistant"], [["meta-ai", "referral", null], "ai_assistant"], [["chatgpt", null, null], "ai_assistant"],
    [[null, "referral", "chatgpt.com"], "ai_assistant"], [[null, null, "chat.openai.com"], "ai_assistant"], [[null, null, "www.perplexity.ai"], "ai_assistant"],
    [[null, null, "grok.com"], "ai_assistant"], [[null, null, "gemini.google.com"], "ai_assistant"], [[null, null, "copilot.microsoft.com"], "ai_assistant"],
    [[null, null, "chat.deepseek.com"], "ai_assistant"], [["Grok", null, null], "ai_assistant"],
    [["claude", null, null], "mcp_directory"], [[null, null, "claude.ai"], "mcp_directory"],
    [[null, null, "www.google.com"], "google"], [["google", "organic", null], "google"], [["x", null, null], "x"], [[null, null, "t.co"], "x"],
    [[null, null, "notmeta.ai"], "other_referral"], [[null, null, "ngrok.io"], "other_referral"], [[null, null, "meta.ai.evil.test"], "other_referral"], [[null, null, "example.org"], "other_referral"],
    [["direct", null, null], "direct"],
  ]) assert.equal(await channel(...args), expected, JSON.stringify(args));
  assert.equal(await channel("chatgpt", null, null, false), "unknown", "kayıt satırı yoksa kanal bilinmiyor");

  // site_page_group Postgres'te de aynı sonucu verir (uygulama rolü çalıştırabilir).
  const pageGroup = async (path) => (await app`SELECT site_page_group(${path}) AS g`)[0].g;
  for (const [path, expected] of [["/", "home"], ["/tr/", "home"], ["/Register", "signup"], ["/pricing/", "pricing"], ["/tr/blog/bir-yazi", "blog"], ["/docs/tr/quickstart", "docs"],
    ["/netlify-alternative", "guides"], ["/zeabur-alternative", "guides"], ["/tr/guven", "company"], ["/tr/acik-kaynak", "company"], ["/en/open-source/my-icons", "company"], ["/en/open-source/a/b", null], ["/legal/terms-of-service", "legal"], ["/clientarea/deployments/new", "account"], ["/unsubscribe", "email_links"],
    ["/.env", null], ["/.git/HEAD", null], ["/actuator/heapdump", null], ["/assets/js/auth.js", null], ["/wp-login.php", null], ["/blog/a.php", null], ["", null], [null, null]])
    assert.equal(await pageGroup(path), expected, String(path));

  const before = await report(admin.id);

  // --- Sentetik ziyaretçiler (TEST-NET aralığı) ---
  await visitor("203.0.113.101", ["/", "/pricing", `/blog/post-${tag}`]);
  await visitor("203.0.113.102", ["/", "/register"]);
  await visitor("203.0.113.103", ["/.env", "/.git/HEAD", "/actuator/heapdump", "/wp-login.php"]);
  const after = await report(admin.id);

  const paths = after.topPages.map((p) => p.path);
  for (const real of ["/", "/pricing", `/blog/post-${tag}`, "/register"]) assert.ok(paths.includes(real), `${real} listede`);
  for (const junk of ["/.env", "/.git/HEAD", "/actuator/heapdump", "/wp-login.php"]) assert.ok(!paths.includes(junk), `${junk} listede olmamalı`);
  assert.ok(after.topPages.every((p) => typeof p.page_group === "string" && p.page_group.length > 0), "her satırın grubu var");
  assert.ok(after.topPages.length <= 40);

  assert.equal(group(after, "home") - group(before, "home"), 2);
  assert.equal(group(after, "pricing") - group(before, "pricing"), 1);
  assert.equal(group(after, "blog") - group(before, "blog"), 1);
  assert.equal(group(after, "signup") - group(before, "signup"), 1);
  assert.equal(after.otherPages.unregistered_ips - before.otherPages.unregistered_ips, 1, "yalnız tarayıcı botu bilinmeyen adres gezdi");
  assert.equal(after.otherPages.paths - before.otherPages.paths, 4);

  const row = (ip) => after.unregisteredVisitors.find((v) => v.ip === ip);
  assert.deepEqual(row("203.0.113.101").visited_paths, ["/", "/pricing", `/blog/post-${tag}`]);
  assert.equal(row("203.0.113.101").other_path_count, 0);
  assert.deepEqual(row("203.0.113.103").visited_paths, [], "bot yalnız bilinmeyen adres gezdi");
  assert.equal(row("203.0.113.103").other_path_count, 4);

  await assert.rejects(app`SELECT admin_audience_report(${crypto.randomUUID()}::uuid, 30)`, /administrator required|permission/i);
  console.log("PASS: audience known pages + AI assistant channel SQL (hosting_app role)");
} finally {
  await owner`DELETE FROM visitor_ip_profiles WHERE ip = ANY(${ips})`;
  for (const id of ids) await owner`DELETE FROM users WHERE id=${id}`;
  await owner.end(); await app.end();
}
