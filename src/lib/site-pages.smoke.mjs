import assert from "node:assert/strict";

// db/206'daki site_page_group() kalıplarını okur ve JS RegExp ile dener (POSIX ARE'nin burada kullanılan alt kümesi aynı anlama gelir).
// Postgres'te gerçekten çalıştığı ayrıca boş bir veritabanında migration uygulanarak sınanır (CI: "Apply every migration twice").
const sql = readFileSync(new URL("../../db/206_audience_known_pages.sql", import.meta.url), "utf8");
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
  for (const [, path] of topLevel.matchAll(/\broute\("([^"]+)"/g)) {
    if (MACHINE_OR_DYNAMIC.has(path)) continue;
    checkedRoutes += 1;
    assert.notEqual(groupOf(`/${path}`), null, `routes.ts rotası /${path} site_page_group() içinde yok: yeni bir migration ekleyin`);
  }
  assert.ok(checkedRoutes > 50, "rota listesi okunabildi");
}

console.log(`✓ site pages: ${Object.values(REAL).flat().length} gerçek sayfa tanındı, ${JUNK.length} bot/404 adresi elendi${routesFile ? `, ${checkedRoutes} panel rotası denetlendi` : " (panel routes.ts bulunamadı, rota denetimi atlandı)"}`);
