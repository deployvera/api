/**
 * Örnek Workspace: uygulamaların varsayılan adresi kısa ve okunur olur
 * (`erp-api.ws.acme.example`). Coolify'ın uzun rastgele sslip.io adresi yerine
 * proje + uygulama adından üretilir. INTERNAL_APP_BASE_DOMAIN tanımsızsa davranış değişmez.
 */

export const INTERNAL_LABEL_MAX = 40;
/** Panelin ve API'nin kendisine ayrılmış etiketler; uygulamalara verilmez. */
export const INTERNAL_RESERVED_LABELS = Object.freeze(["workspace", "api", "panel", "mcp", "proje", "www", "admin", "mail", "coolify", "traefik"]);
const RESERVED = new Set(INTERNAL_RESERVED_LABELS);

/** Etiket tabanı: INTERNAL_APP_BASE_DOMAIN (şema/yol/nokta temizlenmiş, küçük harf) ya da null. */
export const internalAppBaseDomain = (env = process.env) => {
  const value = String(env.INTERNAL_APP_BASE_DOMAIN || "").trim().toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/\/.*$/, "").replace(/^\.+|\.+$/g, "");
  return value || null;
};

export const internalAppScheme = (env = process.env) =>
  String(env.INTERNAL_APP_SCHEME || "http").trim().toLowerCase() === "https" ? "https" : "http";

/** Kısa adres özelliği açık mı: Internal kipi + taban alan adı tanımlı. */
export const internalShortUrlsEnabled = (env = process.env) =>
  String(env.INTERNAL_MODE || "").trim() === "true" && Boolean(internalAppBaseDomain(env));

/** DNS-güvenli etiket: küçük harf [a-z0-9-], Türkçe harfler çevrilir, en çok 40 karakter. Boşsa "". */
export function internalSlug(input, max = INTERNAL_LABEL_MAX) {
  return String(input ?? "")
    .replace(/İ/g, "i").replace(/I/g, "i").toLowerCase()
    .replace(/ç/g, "c").replace(/ğ/g, "g").replace(/ı/g, "i").replace(/ö/g, "o").replace(/ş/g, "s").replace(/ü/g, "u")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
    .slice(0, max).replace(/-+$/g, "");
}

const trimTo = (label, room) => label.slice(0, Math.max(1, room)).replace(/-+$/g, "") || "app";

/**
 * Etiketi seçer. İlk uygulama proje adını alır; sonrakiler `<proje>-<uygulama>`
 * (uygulama adı zaten proje adıyla başlıyorsa tekrarlanmaz). Ayrılmış etiketler `-app`
 * alır; mevcut etiketlerle çakışma `-2`, `-3` … ile çözülür. `taken`: küçük harfli etiket kümesi.
 */
export function chooseAppLabel({ projectName, appName, firstApp = false, taken = new Set() }) {
  const project = internalSlug(projectName);
  const app = internalSlug(appName);
  let base;
  if (!project) base = app || "app";
  else if (firstApp || !app) base = project;
  else if (app === project || app.startsWith(`${project}-`)) base = app;
  else base = `${project}-${app}`;
  base = trimTo(base, INTERNAL_LABEL_MAX);
  if (RESERVED.has(base)) base = trimTo(`${base}-app`, INTERNAL_LABEL_MAX);
  const used = taken instanceof Set ? taken : new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; n < 10_000; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${trimTo(base, INTERNAL_LABEL_MAX - suffix.length)}${suffix}`;
    if (!used.has(candidate) && !RESERVED.has(candidate)) return candidate;
  }
  throw new Error("Uygun uygulama etiketi bulunamadı");
}

/** Ön izleme/geliştirme dağıtımı etiketi: `<etiket>-pr<N>`. */
export const previewAppLabel = (label, prNumber) => {
  const n = String(Math.trunc(Number(prNumber)));
  if (!/^[1-9][0-9]*$/.test(n)) throw new Error("PR numarası geçersiz");
  const suffix = `-pr${n}`;
  return `${trimTo(label, 63 - suffix.length)}${suffix}`;
};

/** Verilen adreslerden (URL ya da host, virgüllü olabilir) taban altındaki etiket kümesi. */
export function takenLabels(hosts, base) {
  const out = new Set();
  const suffix = `.${String(base || "").toLowerCase()}`;
  for (const raw of hosts) {
    for (const part of String(raw ?? "").split(",")) {
      const host = part.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/:?#].*$/, "");
      if (host.endsWith(suffix)) out.add(host.slice(0, -suffix.length));
    }
  }
  return out;
}

/** Bu süreçte az önce verilen etiketler (Coolify listesi önbellekli olduğundan yarışı daraltır). */
const recentlyAssigned = new Map();
const RECENT_TTL_MS = 10 * 60_000;
const recentLabels = (now = Date.now()) => {
  for (const [label, at] of recentlyAssigned) if (now - at > RECENT_TTL_MS) recentlyAssigned.delete(label);
  return new Set(recentlyAssigned.keys());
};
export const rememberAssignedLabel = (label, now = Date.now()) => { recentlyAssigned.set(label, now); };
export const forgetAssignedLabelsForTest = () => recentlyAssigned.clear();

/**
 * Yeni uygulamanın varsayılan adresi (`http://erp-api.ws.acme.example`) ya da, özellik kapalıysa, null
 * (çağıran eski davranışa döner). `existingHosts`: Coolify + veri tabanından bilinen tüm adresler.
 */
export function internalDefaultAppDomain({ projectName, appName, firstApp, existingHosts = [], env = process.env }) {
  if (!internalShortUrlsEnabled(env)) return null;
  const base = internalAppBaseDomain(env);
  const taken = takenLabels(existingHosts, base);
  for (const label of recentLabels()) taken.add(label);
  const label = chooseAppLabel({ projectName, appName, firstApp, taken });
  rememberAssignedLabel(label);
  return `${internalAppScheme(env)}://${label}.${base}`;
}

/**
 * Mevcut uygulamalar için kısa ad planı (yönetici betiği). rows: en eski önce sıralı
 * [{ id, serviceId, projectName, name, domain }]; her servisin en eski uygulaması "ilk" sayılır.
 * Zaten taban alan adı altında olanlar atlanır. -> [{ id, from, to }]
 */
export function planShortNames(rows, { existingHosts = [], env = process.env } = {}) {
  const base = internalAppBaseDomain(env);
  if (!base) throw new Error("INTERNAL_APP_BASE_DOMAIN tanımlı değil");
  const scheme = internalAppScheme(env);
  const taken = takenLabels(existingHosts, base);
  const seen = new Set();
  const plan = [];
  for (const row of rows) {
    const firstApp = !seen.has(row.serviceId);
    seen.add(row.serviceId);
    const current = takenLabels([row.domain], base);
    if (current.size) continue;
    const label = chooseAppLabel({ projectName: row.projectName, appName: row.name, firstApp, taken });
    taken.add(label);
    plan.push({ id: row.id, from: row.domain || null, to: `${scheme}://${label}.${base}` });
  }
  return plan;
}
