// Browser-facing connect page served at GET /. Self-contained: inline CSS, one tiny inline
// script (copy buttons), no external requests, no cookies. Every command/URL below is taken
// from the DeployVera docs (/docs/en/mcp, /docs/tr/mcp) and mcp/README.md.

const SERVER_URL = "https://mcp.deployvera.com/mcp";
const DIRECTORY_URL = "https://claude.ai/directory/connectors/deployvera";
const CURSOR_URL = "https://cursor.com/install-mcp?name=deployvera&config=eyJ1cmwiOiJodHRwczovL21jcC5kZXBsb3l2ZXJhLmNvbS9tY3AifQ%3D%3D";
const CLAUDE_CODE_CMD = `claude mcp add --transport http deployvera ${SERVER_URL}`;
const CURSOR_JSON = `{\n  "mcpServers": {\n    "deployvera": {\n      "url": "${SERVER_URL}"\n    }\n  }\n}`;
const VSCODE_JSON = `{\n  "servers": {\n    "deployvera": {\n      "type": "http",\n      "url": "${SERVER_URL}"\n    }\n  }\n}`;
const CODEX_TOML = `[mcp_servers.deployvera]\nurl = "${SERVER_URL}"\nbearer_token_env_var = "DEPLOYVERA_TOKEN"`;

const COPY = {
  en: {
    lang: "en",
    title: "DeployVera MCP",
    desc: "Deploy your projects from Claude and other AI agents. Hosted MCP server with browser sign-in (OAuth).",
    tagline: "Deploy your projects from Claude and other agents.",
    urlLabel: "Server URL",
    copy: "Copy",
    copied: "Copied",
    connect: "Connect your agent",
    connectSub: "No token needed for OAuth clients: the client opens a DeployVera sign-in in your browser and you choose the permissions.",
    claude: { name: "Claude (web and desktop)", body: "DeployVera is in Claude's connector directory. Open the listing and connect it.", cta: "Open the Claude listing" },
    claudeCode: { name: "Claude Code", body: "Run this, then type /mcp in Claude Code to sign in." },
    cursor: { name: "Cursor", body: "One-click install, or add this to ~/.cursor/mcp.json.", cta: "Install in Cursor" },
    vscode: { name: "VS Code", body: "Add this to your MCP configuration (mcp.json)." },
    codex: { name: "Codex", body: "Uses a personal access token (Settings > AI agent access in the panel). Add this to ~/.codex/config.toml and set DEPLOYVERA_TOKEN." },
    other: { name: "Any other MCP client", body: "Any client with remote HTTP (Streamable HTTP) support: paste the server URL. OAuth clients sign in through the browser; others can send a personal access token as a bearer header." },
    can: "What the agent can do",
    canSub: "22 tools. The agent works with the permissions of the account or token that signed in, never more.",
    groups: [
      ["Projects", "list_projects, get_project, list_services, list_repositories, list_databases, get_database_logs"],
      ["Deploy and builds", "deploy, get_build, get_build_logs, explain_build_failure, cancel_build, rollback"],
      ["Environment", "list_env_vars, set_env_vars, delete_env_var"],
      ["Domains", "check_domain, start_domain_verification, set_domain, remove_domain"],
      ["Create, approvals and support", "create_project, check_approval, report_to_deployvera"],
    ],
    safe: "Safety",
    safeItems: [
      "Rollback, deleting an environment variable, creating a project and attaching or removing a domain need your approval in the browser. The agent gets a link and cannot approve for you. Deploys can be set to ask for approval too.",
      "Reporting an issue or product suggestion requires the separate support permission and creates a ticket in your support inbox.",
      "Environment variable values are never returned to the agent. Only keys and flags are listed.",
      "Plans, payments, billing and account settings are not available to agents. They stay in the panel.",
    ],
    links: "Links",
    docs: "Documentation",
    docsUrl: "https://deployvera.com/docs/en/mcp",
    signup: "Sign up",
    status: "Status",
    github: "Source on GitHub",
    footer: "Stateless server: tokens are not stored. This page sets no cookies and loads nothing from other sites.",
  },
  tr: {
    lang: "tr",
    title: "DeployVera MCP",
    desc: "Claude ve diğer yapay zekâ ajanlarından projelerini yayına al. Tarayıcıdan girişli (OAuth) barındırılan MCP sunucusu.",
    tagline: "Claude ve diğer ajanlardan projelerini yayına al.",
    urlLabel: "Sunucu adresi",
    copy: "Kopyala",
    copied: "Kopyalandı",
    connect: "Ajanını bağla",
    connectSub: "OAuth destekleyen istemcilerde token gerekmez: istemci tarayıcıda DeployVera girişini açar, izinleri sen seçersin.",
    claude: { name: "Claude (web ve masaüstü)", body: "DeployVera, Claude'un bağlayıcı dizininde listelidir. Listeyi açıp bağla.", cta: "Claude listesini aç" },
    claudeCode: { name: "Claude Code", body: "Bunu çalıştır, ardından giriş için Claude Code içinde /mcp yaz." },
    cursor: { name: "Cursor", body: "Tek tıkla kurulum ya da ~/.cursor/mcp.json dosyasına şunu ekle.", cta: "Cursor'a kur" },
    vscode: { name: "VS Code", body: "MCP yapılandırmana (mcp.json) şunu ekle." },
    codex: { name: "Codex", body: "Kişisel erişim jetonu kullanır (panelde Ayarlar > Yapay zekâ ajanı erişimi). ~/.codex/config.toml dosyasına şunu ekle ve DEPLOYVERA_TOKEN değişkenini tanımla." },
    other: { name: "Diğer MCP istemcileri", body: "Uzak HTTP (Streamable HTTP) destekleyen her istemci: sunucu adresini yapıştır. OAuth destekleyenler tarayıcıdan giriş yapar; diğerleri kişisel erişim jetonunu bearer başlığı olarak gönderebilir." },
    can: "Ajan neler yapabilir",
    canSub: "22 araç. Ajan, giriş yapan hesabın veya jetonun yetkisiyle çalışır, bundan fazlasıyla değil.",
    groups: [
      ["Projeler", "list_projects, get_project, list_services, list_repositories, list_databases, get_database_logs"],
      ["Yayın ve build", "deploy, get_build, get_build_logs, explain_build_failure, cancel_build, rollback"],
      ["Ortam değişkenleri", "list_env_vars, set_env_vars, delete_env_var"],
      ["Alan adları", "check_domain, start_domain_verification, set_domain, remove_domain"],
      ["Oluşturma, onay ve destek", "create_project, check_approval, report_to_deployvera"],
    ],
    safe: "Güvenlik",
    safeItems: [
      "Geri alma, ortam değişkeni silme, proje oluşturma ve alan adı bağlama ya da kaldırma tarayıcıda onayını ister. Ajan bir bağlantı alır, senin yerine onaylayamaz. Dağıtımlar da onay isteyecek şekilde ayarlanabilir.",
      "Sorun veya ürün önerisi göndermek için ayrı destek izni gerekir; bildirim panelindeki destek taleplerine eklenir.",
      "Ortam değişkeni değerleri ajana hiçbir zaman döndürülmez; yalnızca anahtarlar ve bayraklar listelenir.",
      "Paket, ödeme, faturalama ve hesap ayarları ajanlara açık değildir; panelde kalır.",
    ],
    links: "Bağlantılar",
    docs: "Dokümantasyon",
    docsUrl: "https://deployvera.com/docs/tr/mcp",
    signup: "Kaydol",
    status: "Durum",
    github: "GitHub'da kaynak",
    footer: "Durumsuz sunucu: jetonlar saklanmaz. Bu sayfa çerez bırakmaz ve başka sitelerden hiçbir şey yüklemez.",
  },
};

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** ?lang=tr|en wins; otherwise a leading Turkish Accept-Language entry selects TR; default EN. */
export function pickLanguage(url = "/", acceptLanguage = "") {
  const q = /[?&]lang=([a-z]{2})(?:&|$)/i.exec(String(url));
  if (q && COPY[q[1].toLowerCase()]) return q[1].toLowerCase();
  const first = String(acceptLanguage).split(",")[0]?.trim().toLowerCase() || "";
  return first.startsWith("tr") ? "tr" : "en";
}

const CSS = `
:root{color-scheme:dark light;--bg:#06080B;--surface:#0E1319;--line:#1d2630;--text:#F2F5F7;--muted:#9aa7b3;--lime:#C6F35C;--ink:#0C1305;--blue:#4D9BFF;--accent:#C6F35C}
@media(prefers-color-scheme:light){:root{--bg:#F3F4F0;--surface:#fff;--line:#dcdfd6;--text:#0A0F15;--muted:#4b5662;--blue:#1A5FC0;--accent:#1A5FC0}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.6 Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
body:before{content:"";position:fixed;inset:0;z-index:-1;background:radial-gradient(60rem 30rem at 85% -10%,rgba(77,155,255,.16),transparent 60%),radial-gradient(40rem 24rem at 0% 0%,rgba(198,243,92,.10),transparent 60%)}
a{color:var(--accent)}
.wrap{max-width:62rem;margin:0 auto;padding:1.25rem 1.25rem 4rem}
nav{display:flex;justify-content:space-between;align-items:center;gap:1rem;font-size:.9rem}
nav .brand{display:flex;align-items:center;gap:.6rem;font-weight:700;color:var(--text);text-decoration:none}
nav img{width:28px;height:28px;border-radius:7px}
.sw a{color:var(--muted);text-decoration:none;padding:.15rem .4rem;border-radius:6px}
.sw a[aria-current=true]{color:var(--text);background:var(--surface);border:1px solid var(--line)}
header.hero{padding:4.5rem 0 2rem}
.hero img{width:64px;height:64px;border-radius:16px;display:block;margin-bottom:1.25rem}
h1{font-size:clamp(2.2rem,6vw,3.6rem);line-height:1.05;letter-spacing:-.03em;margin:0 0 .75rem}
.tag{font-size:clamp(1.05rem,2.4vw,1.35rem);color:var(--muted);margin:0 0 2rem;max-width:36rem}
.urlbox{display:flex;gap:.5rem;align-items:center;background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:.5rem .5rem .5rem 1rem;max-width:40rem}
.urlbox code{flex:1;font:600 .95rem ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow-x:auto;white-space:nowrap}
.lbl{display:block;font-size:.75rem;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);margin-bottom:.4rem}
button.cp,a.btn{font:600 .85rem Inter,system-ui,sans-serif;background:var(--lime);color:var(--ink);border:0;border-radius:9px;padding:.55rem .9rem;cursor:pointer;text-decoration:none;display:inline-block;white-space:nowrap}
button.cp:hover,a.btn:hover{filter:brightness(1.07)}
button.cp:focus-visible,a.btn:focus-visible,a:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
h2{font-size:1.5rem;letter-spacing:-.02em;margin:3.5rem 0 .4rem}
.sub{color:var(--muted);margin:0 0 1.25rem;max-width:42rem}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(19rem,100%),1fr));gap:1rem}
.card{background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:1.1rem;min-width:0}
.card h3{margin:0 0 .35rem;font-size:1.05rem}
.card p{margin:0 0 .8rem;color:var(--muted);font-size:.93rem}
.card p:last-child{margin-bottom:0}
.code{position:relative;background:var(--bg);border:1px solid var(--line);border-radius:10px;margin:.2rem 0}
.code pre{margin:0;padding:.8rem 5.2rem .8rem .8rem;overflow-x:auto}
.code code{font:.82rem/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.code .cp{position:absolute;top:.4rem;right:.4rem;padding:.3rem .6rem;font-size:.75rem}
dl{margin:0;display:grid;gap:.75rem}
dt{font-weight:700}
dd{margin:0;color:var(--muted);font:.85rem/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow-wrap:anywhere}
.safe{border-left:3px solid var(--lime);padding:.2rem 0 .2rem 1rem;margin-top:1.5rem}
.safe h3{margin:0 0 .4rem}
.safe ul{margin:0;padding-left:1.1rem;color:var(--muted)}
.safe li{margin:.3rem 0}
.links{display:flex;flex-wrap:wrap;gap:.6rem}
.links a{border:1px solid var(--line);background:var(--surface);color:var(--text);text-decoration:none;border-radius:10px;padding:.6rem 1rem;font-weight:600;font-size:.92rem}
.links a:hover{border-color:var(--accent)}
footer{margin-top:3.5rem;color:var(--muted);font-size:.82rem}
`;

const SCRIPT = `document.addEventListener("click",function(e){var b=e.target.closest("[data-copy]");if(!b)return;var t=b.getAttribute("data-copy"),o=b.textContent,d=function(){b.textContent=b.getAttribute("data-done");setTimeout(function(){b.textContent=o},1500)};if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).then(d,function(){})}else{var a=document.createElement("textarea");a.value=t;document.body.appendChild(a);a.select();try{document.execCommand("copy");d()}catch(x){}a.remove()}});`;

export function renderRootHtml(lang = "en") {
  const c = COPY[lang] || COPY.en;
  const other = lang === "tr" ? "en" : "tr";
  const copyBtn = (text) => `<button type="button" class="cp" data-copy="${esc(text)}" data-done="${esc(c.copied)}">${esc(c.copy)}</button>`;
  const code = (text) => `<div class="code"><pre><code>${esc(text)}</code></pre>${copyBtn(text)}</div>`;
  const card = (def, inner) => `<div class="card"><h3>${esc(def.name)}</h3><p>${esc(def.body)}</p>${inner}</div>`;
  return (
    `<!DOCTYPE html><html lang="${c.lang}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${esc(c.title)}</title><meta name="description" content="${esc(c.desc)}">` +
    `<meta name="theme-color" content="#06080B">` +
    `<link rel="icon" href="/favicon.png" sizes="512x512">` +
    `<link rel="icon" href="/icon.svg" type="image/svg+xml">` +
    `<link rel="apple-touch-icon" href="/apple-touch-icon.png">` +
    `<style>${CSS}</style></head><body><div class="wrap">` +
    `<nav><a class="brand" href="/?lang=${c.lang}"><img src="/icon.svg" alt="" width="28" height="28">DeployVera</a>` +
    `<span class="sw"><a href="/?lang=en"${lang === "en" ? ' aria-current="true"' : ""} hreflang="en">EN</a><a href="/?lang=tr"${lang === "tr" ? ' aria-current="true"' : ""} hreflang="tr">TR</a></span></nav>` +
    `<header class="hero"><img src="/icon.svg" alt="DeployVera" width="64" height="64"><h1>DeployVera MCP</h1>` +
    `<p class="tag">${esc(c.tagline)}</p>` +
    `<span class="lbl">${esc(c.urlLabel)}</span><div class="urlbox"><code>${SERVER_URL}</code>${copyBtn(SERVER_URL)}</div></header>` +
    `<main><h2>${esc(c.connect)}</h2><p class="sub">${esc(c.connectSub)}</p><div class="grid">` +
    card(c.claude, `<a class="btn" href="${DIRECTORY_URL}" rel="noopener">${esc(c.claude.cta)}</a>`) +
    card(c.claudeCode, code(CLAUDE_CODE_CMD)) +
    card(c.cursor, `<p><a class="btn" href="${CURSOR_URL}" rel="noopener">${esc(c.cursor.cta)}</a></p>${code(CURSOR_JSON)}`) +
    card(c.vscode, code(VSCODE_JSON)) +
    card(c.codex, code(CODEX_TOML)) +
    card(c.other, "") +
    `</div><h2>${esc(c.can)}</h2><p class="sub">${esc(c.canSub)}</p><div class="card"><dl>` +
    c.groups.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("") +
    `</dl></div><div class="safe"><h3>${esc(c.safe)}</h3><ul>${c.safeItems.map((i) => `<li>${esc(i)}</li>`).join("")}</ul></div>` +
    `<h2>${esc(c.links)}</h2><div class="links"><a href="${c.docsUrl}">${esc(c.docs)}</a><a href="https://deployvera.com">${esc(c.signup)}</a>` +
    `<a href="https://status.deployvera.com">${esc(c.status)}</a><a href="https://github.com/deployvera/deployvera-mcp" rel="noopener">${esc(c.github)}</a></div></main>` +
    `<footer>${esc(c.footer)} <a href="/?lang=${other}" hreflang="${other}">${other.toUpperCase()}</a></footer></div><script>${SCRIPT}</script></body></html>\n`
  );
}
