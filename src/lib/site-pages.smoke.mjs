import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";

// db/206'daki site_page_group() kalıplarını okur ve JS RegExp ile dener (POSIX ARE'nin burada kullanılan alt kümesi aynı anlama gelir).
// Postgres'te gerçekten çalıştığı ayrıca boş bir veritabanında migration uygulanarak sınanır (CI: "Apply every migration twice").
const sql = readFileSync(new URL("../../db/206_audience_known_pages.sql", import.meta.url), "utf8");
// Kalıplar site_page_group()'u en son yeniden tanımlayan migration'dan okunur (206'dan sonra yenileri eklenir).
const dbDir = new URL("../../db/", import.meta.url);
const latestFn = readdirSync(dbDir).filter((name) => /^\d+_.*\.sql$/.test(name)).sort()
  .filter((name) => readFileSync(new URL(name, dbDir), "utf8").includes("CREATE OR REPLACE FUNCTION site_page_group")).at(-1);
const fnSql = readFileSync(new URL(latestFn, dbDir), "utf8");
const rules = [...fnSql.matchAll(/WHEN p ~ '([^']+)' THEN '([a-z_]+)'/g)].map(([, pattern, group]) => ({ group, regex: new RegExp(pattern) }));
assert.ok(rules.length >= 10, "kalıplar okunabildi");

const normalize = (path) => {
  const trimmed = String(path ?? "").trim();
  return (trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed).toLowerCase();
};
const groupOf = (path) => rules.find(({ regex }) => regex.test(normalize(path)))?.group ?? null;

// Gerçek sayfalar: panelin herkese açık rotaları.
const REAL = {
  home: ["/", "/tr", "/en", "/zh", "/tr/", "/EN"],
  signup: ["/login", "/register", "/verify-otp", "/forgot-password", "/reset-password", "/Register/"],
  pricing: ["/pricing", "/welcome", "/hosting", "/docker", "/vps", "/vds"],
  blog: ["/blog", "/tr/blog", "/blog/some-post-slug", "/tr/blog/bir-yazi-adi", "/blog/"],
  docs: ["/docs", "/docs/tr/quickstart", "/docs/quickstart", "/docs/en"],
  guides: ["/tr/docker-hosting", "/en/docker-hosting", "/netlify-alternative", "/supabase-migration", "/deploy-from-claude-code", "/de/netlify-alternative", "/zh/deploy-from-claude-code", "/n8n-hosting", "/tr/n8n-sunucu", "/for-agencies", "/mcp-server-hosting", "/ai-integration", "/heroku-alternative", "/zeabur-alternative", "/tr/zeabur-alternatifi", "/deno-deploy-alternative", "/vercel-alternative", "/zh/vercel-alternative", "/fr/vercel-alternative", "/deployvera-paas"],
  company: ["/about", "/contact", "/help", "/status", "/security", "/tools/compose-check", "/tr/guven", "/en/trust", "/zh/trust", "/tr/acik-kaynak", "/en/open-source", "/de/open-source", "/zh/open-source/", "/tr/acik-kaynak/ornek-proje", "/fr/open-source/my-icons"],
  legal: ["/legal", "/legal/terms-of-service"],
  account: ["/clientarea", "/clientarea/services", "/clientarea/deployments/new", "/client-panel", "/oauth/authorize", "/approve/abc-123"],
  email_links: ["/unsubscribe", "/newsletter/confirm"],
};
for (const [group, paths] of Object.entries(REAL)) {
  for (const path of paths) assert.equal(groupOf(path), group, `${path} → ${group}`);
}

// Yönetim ekranındaki bot/404 adresleri ve benzerleri tanınmaz.
const JUNK = [
  "/.bash_history", "/.env", "/.env.production", "/.git/HEAD", "/.npmrc", "/.ssh/id_ed25519", "/.ssh/id_rsa", "/.svn/wc.db",
  "/.vscode/sftp.json", "/_vti_pvt/service.pwd", "/actuator/heapdump", "/assets/js/auth.js", "/assets/js/message.js", "/assets/js/qr_modal.js",
  "/wp-login.php", "/wp-admin/", "/phpmyadmin", "/server-status", "/admin", "/config.json", "/backup.zip", "/xmlrpc.php",
  "/blog/../../etc/passwd", "/blog/a.php", "/docs/tr/a/b/c", "/docs/llms.txt", "/legal/x.y", "/login/extra", "/pricing/", "//login",
  "/tr/blog/x/y", "/docker/../.env", "/robots.txt", "/sitemap.xml", "/api/health", "/tiramisu", "/tiramisu/users", "/clientarea/../.env", "/en/open-source/a/b", "/tr/open-source", "/en/acik-kaynak",
  "/clientarea/.env", "", "   ", null, undefined, "login", "/%2e%2e/", "/index.php",
];
for (const path of JUNK) {
  // "/pricing/" sondaki eğik çizgiyle gerçek sayfadır; aşağıda ayrıca doğrulanır.
  if (path === "/pricing/") { assert.equal(groupOf(path), "pricing"); continue; }
  assert.equal(groupOf(path), null, `${JSON.stringify(path)} listede olmamalı`);
}

// Her kural ayrı gruptur ve gruplar panelin etiket listesiyle aynıdır.
const groups = [...new Set(rules.map((rule) => rule.group))];
assert.deepEqual(groups, ["home", "signup", "pricing", "blog", "docs", "guides", "company", "legal", "account", "email_links"]);

// Rapor yapısı: yeni alanlar var, eski ham yol sıralaması geri gelmedi.
assert.match(sql, /'pageGroups'/);
assert.match(sql, /'otherPages'/);
assert.match(sql, /WHERE h\.page_group IS NOT NULL\s+GROUP BY h\.path, h\.page_group/);
assert.match(sql, /AS other_path_count/);
assert.match(sql, /GRANT EXECUTE ON FUNCTION site_page_group\(text\) TO hosting_app/);
assert.doesNotMatch(sql, /LIMIT 15\s*\),\s*unregistered_list/, "ham 15 satırlık liste kalmadı");

// Yerel sürüm koruması: panelin routes.ts dosyası yanımızdaysa her herkese açık, sabit rota tanınmalı.
const candidates = [process.env.PANEL_ROUTES_FILE, ...["user-panel-harita", "user-panel-rapor-isinma", "user-panel"].map((dir) => new URL(`../../../${dir}/app/routes.ts`, import.meta.url).pathname)].filter(Boolean);
const routesFile = candidates.find((file) => existsSync(file));
let checkedRoutes = 0;
if (routesFile) {
  const source = readFileSync(routesFile, "utf8");
  // Üst düzey route("…") çağrıları; clientarea/tiramisu alt rotaları kendi grubunda ya da yönetimde.
  const topLevel = source.split(/route\("clientarea"/)[0];
  const MACHINE_OR_DYNAMIC = new Set(["api/health", "robots.txt", "workspace.webmanifest", "sitemap.xml", "llms.txt", "llms-full.txt", "docs/llms.txt", "docs/platform.json", "docs/:language/:slug.md", "docs/*", ":product", "tr/blog/:slug", "blog/:slug", "legal/:slug", "approve/:id", "tr/acik-kaynak/:slug", "en/open-source/:slug", "de/open-source/:slug", "fr/open-source/:slug", "zh/open-source/:slug"]);
  for (const [, path] of topLevel.matchAll(/\broute\("([^"]+)"/g)) {
    if (MACHINE_OR_DYNAMIC.has(path)) continue;
    checkedRoutes += 1;
    assert.notEqual(groupOf(`/${path}`), null, `routes.ts rotası /${path} site_page_group() içinde yok: yeni bir migration ekleyin`);
  }
  assert.ok(checkedRoutes > 50, "rota listesi okunabildi");
}

console.log(`✓ site pages: ${Object.values(REAL).flat().length} gerçek sayfa tanındı, ${JUNK.length} bot/404 adresi elendi${routesFile ? `, ${checkedRoutes} panel rotası denetlendi` : " (panel routes.ts bulunamadı, rota denetimi atlandı)"}`);
