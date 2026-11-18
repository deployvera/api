// Trivy raporunda bir bulgunun "platform tabanından" (Nixpacks'in koyduğu temel imaj + Nix paketleri)
// mı yoksa müşterinin kendi bağımlılıklarından mı geldiğini belirler. Saf fonksiyonlar; DB/ağ yok.
// Kural ve gerekçe: docs/ops/image-vuln-scan.md "Platform tabanı atfı".
//
// Yalnız Nixpacks ile derlenen uygulamalar için çalışır (deployments.build_pack = 'nixpacks' VE imajda
// Nixpacks izi). Dockerfile uygulamaları kendi tabanının sahibidir: hiçbir bulgu platforma yazılmaz.
// Belirsiz her durum MÜŞTERİ sayılır (bulgu gizlenmez, yanlışlıkla görünür kalır).

export const ATTRIBUTION_VERSION = 1;

// Nixpacks'in ürettiği Dockerfile: FROM <taban> -> WORKDIR /app -> COPY .nixpacks/*.nix -> RUN nix-env -if ...
// -> (isteğe bağlı apt-get) -> COPY . /app -> RUN <kurulum/derleme>. İlk Nixpacks adımından ÖNCEKİ katmanlar tabandır.
const NIXPACKS_STEP = /\.nixpacks\/|nixpacks|nix-env\b|nix-collect-garbage|nix-store\b/i;
const NIX_LAYER = /nix-env\b|nix-collect-garbage|nix-store\b|\.nixpacks\/.*\.nix/i;
const NIX_PATH = /^(?:nix\/(?:store|var)|root\/\.nix-profile|root\/\.nix-defexpr|root\/\.nix-channels)(?:\/|$)/;
const APP_PATH = /^app(?:\/|$)/;

const normalizePath = (value) => String(value || "").replace(/^\.?\//, "");
const looksLikePath = (value) => typeof value === "string" && /[/\\]/.test(value);

function imageConfig(report) {
  const config = report?.Metadata?.ImageConfig;
  return config && typeof config === "object" ? config : {};
}

/** Katman haritası: diffID -> {ordinal, createdBy, created}. Geçmiş ile diff_ids eşleşmezse güvenilmez. */
export function layerMap(report) {
  const config = imageConfig(report);
  const history = Array.isArray(config.history) ? config.history : [];
  const diffIds = Array.isArray(config.rootfs?.diff_ids) ? config.rootfs.diff_ids : [];
  const entries = history.filter((entry) => entry && entry.empty_layer !== true);
  const reliable = diffIds.length > 0 && entries.length === diffIds.length;
  const byDiffId = new Map();
  if (reliable) {
    entries.forEach((entry, ordinal) => {
      byDiffId.set(diffIds[ordinal], { ordinal, createdBy: String(entry.created_by || ""), created: entry.created ?? null });
    });
  }
  return { reliable, entries, byDiffId };
}

function hasNixpacksEvidence(report) {
  const config = imageConfig(report);
  const env = config.config?.Env ?? [];
  if (env.some((entry) => /^NIXPACKS_[A-Z_]+=/.test(String(entry)))) return true;
  return (config.history ?? []).some((entry) => /\.nixpacks\/|nixpacks/i.test(String(entry?.created_by || "")));
}

/**
 * İmaj için atıf bağlamı. `buildPack`: deployments.build_pack. Nixpacks değilse `nixpacks: false` döner
 * ve hiçbir bulgu platform sayılmaz.
 */
export function attributionContext(report, { buildPack } = {}) {
  const none = { nixpacks: false, reliable: false, baseBuiltAt: null, isPlatform: () => false };
  if (String(buildPack || "").toLowerCase() !== "nixpacks" || !hasNixpacksEvidence(report)) return none;

  const { reliable, entries, byDiffId } = layerMap(report);
  // İlk Nixpacks adımının katman sırası: bundan öncekiler FROM imajından (taban) gelir.
  const firstStep = reliable ? entries.findIndex((entry) => NIXPACKS_STEP.test(String(entry.created_by || ""))) : -1;
  const boundaryKnown = reliable && firstStep > 0;

  const layerOf = (diffId) => (diffId ? byDiffId.get(diffId) ?? null : null);
  const inBase = (layer) => Boolean(boundaryKnown && layer && layer.ordinal < firstStep);
  const inNixLayer = (layer) => Boolean(layer) && NIX_LAYER.test(layer.createdBy);

  // Taban tarihi: FROM imajının katmanlarının en yenisi (önbellekten gelen eski taban da doğru görünür).
  let baseBuiltAt = null;
  if (boundaryKnown) {
    const times = entries.slice(0, firstStep).map((entry) => Date.parse(entry.created)).filter(Number.isFinite);
    if (times.length) baseBuiltAt = new Date(Math.max(...times)).toISOString();
  }
  if (!baseBuiltAt) {
    const created = Date.parse(imageConfig(report).created);
    if (Number.isFinite(created)) baseBuiltAt = new Date(created).toISOString();
  }

  /** result: Trivy Result; vuln: Trivy Vulnerability. true = platform tabanı. */
  const isPlatform = (result, vuln) => {
    const layer = layerOf(vuln?.Layer?.DiffID);
    // OS paketleri: yalnız taban imajın katmanları. Sonradan apt-get ile eklenenler müşteri seçimidir (aptPkgs).
    if (result?.Class === "os-pkgs") return inBase(layer);
    const path = normalizePath(vuln?.PkgPath || (looksLikePath(result?.Target) ? result.Target : ""));
    if (!path || APP_PATH.test(path)) return false; // uygulama içi ya da yol bilinmiyor: müşteri
    if (NIX_PATH.test(path)) return true; // Nix mağazası yalnız Nixpacks'in seçtiği araç zincirinden gelir
    return inBase(layer) || inNixLayer(layer); // /usr/lib/node_modules gibi taban/Nix katmanı kökleri
  };
  return { nixpacks: true, reliable: boundaryKnown, baseBuiltAt, isPlatform };
}
