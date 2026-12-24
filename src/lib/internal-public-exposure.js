/**
 * Örnek Workspace: uygulamayı dış ağa (internete) açma. Varsayılan her uygulama yalnız şirket içindedir
 * (`<etiket>.<INTERNAL_APP_BASE_DOMAIN>`, http). Yalnız yöneticiler uygulamayı `https://<etiket>.app.acme.example`
 * adresinde yayımlayabilir; kullanıcılar dış adres ekleyemez, değiştiremez, özel alan adı bağlayamaz.
 * Saf yardımcılar burada; Coolify/veri tabanı işi `makePublicExposure` içinde (bağımlılıklar dışarıdan verilir).
 */
import { applyDomains as applyEngineDomains, isEngine } from "./runtime.js";
import { INTERNAL_RESERVED_LABELS, internalAppBaseDomain, internalSlug } from "./internal-app-host.js";

export const PUBLIC_LABEL_PATTERN = /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/;
const RESERVED = new Set(INTERNAL_RESERVED_LABELS);

export class PublicExposureError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.name = "PublicExposureError";
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

/** Dış alan adı tabanı (varsayılan app.acme.example); şema/yol/nokta temizlenir. */
export const internalPublicBaseDomain = (env = process.env) => {
  const value = String(env.INTERNAL_PUBLIC_APP_BASE_DOMAIN || "").trim().toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/\/.*$/, "").replace(/^\.+|\.+$/g, "");
  return value || "app.acme.example";
};

export const internalPublicScheme = (env = process.env) =>
  String(env.INTERNAL_PUBLIC_APP_SCHEME || "https").trim().toLowerCase() === "http" ? "http" : "https";

/** Etiketi doğrular (küçük harfe çevirir). Biçim hatası ve ayrılmış etiket 400. */
export function validatePublicLabel(input) {
  const label = String(input ?? "").trim().toLowerCase();
  if (!PUBLIC_LABEL_PATTERN.test(label)) {
    throw new PublicExposureError("PUBLIC_SUBDOMAIN_INVALID", "Alt alan adı yalnız küçük harf, rakam ve tire içerebilir (en çok 40 karakter)");
  }
  if (RESERVED.has(label)) {
    throw new PublicExposureError("PUBLIC_SUBDOMAIN_RESERVED", "Bu alt alan adı sistem için ayrılmış");
  }
  return label;
}

export const publicHostFor = (label, env = process.env) => `${label}.${internalPublicBaseDomain(env)}`;
export const publicUrlFor = (label, env = process.env) => `${internalPublicScheme(env)}://${publicHostFor(label, env)}`;

/** Kayıtlı `public_domain` (tam ana bilgisayar adı) -> URL; boşsa null. */
export const publicUrlFromHost = (host, env = process.env) =>
  host ? `${internalPublicScheme(env)}://${String(host).trim().toLowerCase()}` : null;

/** Uygulamanın iç adresindeki ilk etiket (varsayılan dış alt alan adı). İç taban altında değilse addan üretilir. */
export function defaultPublicLabel(deployment, env = process.env) {
  const base = internalAppBaseDomain(env);
  try {
    const host = new URL(String(deployment?.domain || "")).hostname.toLowerCase();
    if (base && host.endsWith(`.${base}`)) {
      const label = host.slice(0, -(base.length + 1));
      if (PUBLIC_LABEL_PATTERN.test(label)) return label;
    }
  } catch { /* geçersiz adres: addan üret */ }
  return internalSlug(deployment?.name) || "app";
}

export const suffixedPublicLabel = (label, n) => {
  const suffix = `-${n}`;
  return `${label.slice(0, 40 - suffix.length).replace(/-+$/, "")}${suffix}`;
};

/** Dolu etiketlerden sonra ilk boş `-2`, `-3` … önerisi (ayrılmış etiketler atlanır). */
export function suggestPublicLabel(label, taken = new Set()) {
  const used = taken instanceof Set ? taken : new Set(taken);
  for (let n = 2; n < 10_000; n += 1) {
    const candidate = suffixedPublicLabel(label, n);
    if (!used.has(candidate) && !RESERVED.has(candidate)) return candidate;
  }
  throw new PublicExposureError("PUBLIC_SUBDOMAIN_UNAVAILABLE", "Uygun alt alan adı bulunamadı", 409);
}

/**
 * Coolify `domains` listesi: iç (http) adres HER ZAMAN korunur, dış adres eklenir. `baseDomains`
 * uygulamanın dış ağ dışındaki adresleri (iç adres [+ varsa özel alan adları]); yinelenenler elenir.
 */
export function buildFqdnList(baseDomains, publicUrl) {
  const list = [];
  for (const raw of [...(Array.isArray(baseDomains) ? baseDomains : [baseDomains]), publicUrl]) {
    const value = String(raw || "").trim().replace(/\/+$/, "");
    if (value && !list.some((item) => item.toLowerCase() === value.toLowerCase())) list.push(value);
  }
  return list;
}

/** Kullanıcı yollarını Internal kipinde kapatan ara katman: 403 PUBLIC_EXPOSURE_ADMIN_ONLY. */
export const makePublicExposureAdminOnly = (isInternal) => (_req, res, next) => (isInternal()
  ? res.status(403).json({ status: "Only administrators can change external access", code: "PUBLIC_EXPOSURE_ADMIN_ONLY" })
  : next());

const unsupported = (message = "Bu kaynak türü dış ağa açılamaz") =>
  new PublicExposureError("PUBLIC_EXPOSURE_UNSUPPORTED", message, 400);

/** Dış ağa açılabilir mi: yalnız tek APPLICATION, iç adresi olan, internete kapalı olmayan, Compose/devralınmış olmayan. */
export function assertExposable(deployment) {
  if (String(deployment?.coolify_resource_kind || "APPLICATION").toUpperCase() !== "APPLICATION" || !deployment?.coolify_app_uuid) throw unsupported();
  if (deployment.adopted === true || deployment.adopted_at || deployment.is_adopted === true) throw unsupported("Devralınan kaynaklar dış ağa açılamaz");
  if (deployment.build_pack === "dockercompose") throw unsupported("Compose uygulamaları dış ağa açılamaz");
  if (deployment.exposure === "PRIVATE") throw unsupported("Erişimi kapalı uygulama dış ağa açılamaz");
  if (!deployment.domain) throw unsupported("Uygulamanın iç adresi bulunamadı");
}

/**
 * Hizmet: { getOwner(deploymentId), findDeployment(ownerId, id), withUser(ownerId, fn), takenHosts(hosts), coolify, baseDomainsFor? }.
 * Yazma sırası setCustomDomain ile aynı: önce veri tabanı (benzersizlik çakışmayı yakalar), sonra Coolify; hatada geri alınır.
 */
export function makePublicExposure({ getOwner, findDeployment, withUser, takenHosts, coolify, baseDomainsFor, env = process.env }) {
  const baseDomains = (deployment) => (baseDomainsFor ? baseDomainsFor(deployment) : [String(deployment.domain).replace(/\/+$/, "")]);
  const load = async (deploymentId) => {
    const ownerId = await getOwner(deploymentId);
    const deployment = ownerId ? await findDeployment(ownerId, deploymentId) : null;
    if (!deployment) throw new PublicExposureError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı", 404);
    return { ownerId, deployment };
  };
  const applyDomains = async (deployment, domains) => {
    if (isEngine(deployment)) { // rota ön proxy'de: yeniden başlatma gerekmez
      const result = await applyEngineDomains(deployment, domains);
      // Trafik hâlâ eski kopyadaysa adres kapanmaz/açılmaz; kayda "yapıldı" yazılmasın.
      if (result?.skipped) throw new PublicExposureError("PUBLIC_EXPOSURE_UNSUPPORTED", "Projenin trafiği henüz yeni altyapıda değil; dış erişim şimdi değiştirilemiyor", 409);
      return;
    }
    await coolify.setApplicationDomains(deployment.coolify_app_uuid, domains);
    if (deployment.status === "LIVE") await coolify.restartApplication(deployment.coolify_app_uuid);
  };

  /** Adaylardan dolu olanların etiketleri (tüm sahiplerde; RLS'i aşan SECURITY DEFINER fonksiyonla). */
  async function takenLabels(candidates) {
    const hosts = candidates.map((label) => publicHostFor(label, env));
    const rows = await takenHosts(hosts);
    return new Set(rows.map((row) => String(row.host ?? row).split(".")[0]));
  }

  async function enable(adminId, deploymentId, { subdomain } = {}) {
    const { ownerId, deployment } = await load(deploymentId);
    assertExposable(deployment);
    const label = validatePublicLabel(subdomain ?? defaultPublicLabel(deployment, env));
    const host = publicHostFor(label, env);
    if (String(deployment.public_domain || "").toLowerCase() === host) return { deployment, publicUrl: publicUrlFor(label, env), changed: false };

    const previousHost = deployment.public_domain || null;
    const previousAt = deployment.public_exposed_at || null;
    const previousBy = deployment.public_exposed_by || null;
    try {
      await withUser(ownerId, (tx) => tx`
        UPDATE deployments SET public_domain = ${host}, public_exposed_at = NOW(), public_exposed_by = ${adminId}, updated_at = NOW()
        WHERE id = ${deploymentId}
      `);
    } catch (error) {
      if (error?.code === "23505") {
        const candidates = [label, ...Array.from({ length: 20 }, (_, i) => suffixedPublicLabel(label, i + 2))];
        const taken = await takenLabels(candidates).catch(() => new Set());
        taken.add(label);
        throw new PublicExposureError("PUBLIC_SUBDOMAIN_TAKEN", "Bu alt alan adı başka bir uygulamada kullanılıyor", 409, { suggestion: suggestPublicLabel(label, taken) });
      }
      throw error;
    }
    try {
      await applyDomains(deployment, buildFqdnList(baseDomains(deployment), publicUrlFor(label, env)));
    } catch (error) {
      await withUser(ownerId, (tx) => tx`
        UPDATE deployments SET public_domain = ${previousHost}, public_exposed_at = ${previousAt}, public_exposed_by = ${previousBy}
        WHERE id = ${deploymentId} AND lower(public_domain) = ${host}
      `).catch(() => {});
      const previousDomains = buildFqdnList(baseDomains(deployment), previousHost ? publicUrlFromHost(previousHost, env) : null);
      await (isEngine(deployment) ? applyEngineDomains(deployment, previousDomains) : coolify.setApplicationDomains(deployment.coolify_app_uuid, previousDomains)).catch(() => {});
      throw error;
    }
    return { deployment: await findDeployment(ownerId, deploymentId), publicUrl: publicUrlFor(label, env), previousHost, changed: true };
  }

  async function disable(adminId, deploymentId) {
    const { ownerId, deployment } = await load(deploymentId);
    if (String(deployment?.coolify_resource_kind || "APPLICATION").toUpperCase() !== "APPLICATION" || !deployment.coolify_app_uuid) throw unsupported();
    if (!deployment.public_domain) return { deployment, changed: false, previousHost: null };
    const previousHost = deployment.public_domain;
    await applyDomains(deployment, buildFqdnList(baseDomains(deployment), null));
    await withUser(ownerId, (tx) => tx`
      UPDATE deployments SET public_domain = NULL, public_exposed_at = NULL, public_exposed_by = NULL, updated_at = NOW()
      WHERE id = ${deploymentId}
    `);
    return { deployment: await findDeployment(ownerId, deploymentId), changed: true, previousHost };
  }

  return { enable, disable };
}

/** Yönetici listesi satırı -> API biçimi. */
export const publicAppView = (row, env = process.env) => ({
  id: row.id,
  name: row.name,
  owner: { id: row.owner_id, email: row.owner_email },
  internalUrl: row.internal_url || null,
  publicUrl: publicUrlFromHost(row.public_domain, env),
  publicDomain: row.public_domain,
  exposedAt: row.public_exposed_at,
  exposedBy: row.public_exposed_by ? { id: row.public_exposed_by, email: row.exposed_by_email || null } : null,
  status: row.status,
});
