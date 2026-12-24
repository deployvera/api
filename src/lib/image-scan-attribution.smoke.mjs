import assert from "node:assert/strict";
import { attributionContext, layerMap } from "./image-scan-attribution.js";
import { reduceTrivyReport } from "./image-scan-report.js";
import { scanView, platformView, PLATFORM_LAYER_NOTE } from "./image-scan-view.js";
import { toSecurity } from "./assistant-stack.js";

// Nixpacks imajının katmanları (sıra = rootfs.diff_ids sırası):
//  0,1  taban imaj (ubuntu + nixpacks tabanı)       -> platform
//  2    COPY .nixpacks/nixpkgs-*.nix                -> ilk Nixpacks adımı (sınır)
//  3    RUN nix-env -if ...                         -> platform (Nix araç zinciri)
//  4    RUN apt-get install ... (aptPkgs)           -> müşteri seçimi
//  5    COPY . /app                                 -> müşteri
//  6    RUN npm ci                                  -> müşteri
const history = [
  { created: "2026-11-01T00:00:00Z", created_by: "/bin/sh -c #(nop) ADD file:abc in / " },
  { created: "2026-11-02T00:00:00Z", created_by: "RUN /bin/sh -c apt-get update && apt-get install -y curl # buildkit" },
  { created: "2026-11-02T00:00:01Z", created_by: "WORKDIR /app/", empty_layer: true },
  { created: "2026-11-17T10:00:00Z", created_by: "COPY .nixpacks/nixpkgs-abc.nix .nixpacks/ # buildkit" },
  { created: "2026-11-17T10:01:00Z", created_by: "RUN /bin/sh -c nix-env -if .nixpacks/nixpkgs-abc.nix && nix-collect-garbage -d # buildkit" },
  { created: "2026-11-17T10:02:00Z", created_by: "RUN /bin/sh -c apt-get install -y --no-install-recommends imagemagick # buildkit" },
  { created: "2026-11-17T10:03:00Z", created_by: "COPY . /app/. # buildkit" },
  { created: "2026-11-17T10:04:00Z", created_by: "RUN /bin/sh -c npm ci # buildkit" },
];
const diffIds = Array.from({ length: 7 }, (_, i) => `sha256:layer${i}`);
const metadata = {
  ImageConfig: {
    created: "2026-11-17T10:05:00Z",
    config: { Env: ["PATH=/usr/bin", "NIXPACKS_PATH=/app/node_modules/.bin"] },
    history,
    rootfs: { diff_ids: diffIds },
  },
};
const vuln = (id, pkg, severity, layer, extra = {}) => ({
  VulnerabilityID: id, PkgName: pkg, InstalledVersion: "1.0", FixedVersion: "1.1", Severity: severity,
  Layer: layer == null ? undefined : { DiffID: diffIds[layer] }, ...extra,
});
const report = {
  Metadata: metadata,
  Results: [
    { Target: "ubuntu 22.04", Class: "os-pkgs", Type: "ubuntu", Vulnerabilities: [
      vuln("CVE-2026-0001", "libssl3", "CRITICAL", 0),          // taban -> platform
      vuln("CVE-2026-0002", "curl", "HIGH", 1),                 // taban -> platform
      vuln("CVE-2026-0003", "imagemagick", "HIGH", 4),          // aptPkgs katmanı -> müşteri
      vuln("CVE-2026-0004", "mystery", "LOW", null),            // katman bilinmiyor -> müşteri
    ] },
    { Target: "Node.js", Class: "lang-pkgs", Type: "node-pkg", Vulnerabilities: [
      vuln("CVE-2026-0010", "tar", "HIGH", 3, { PkgPath: "nix/store/abc-nodejs-20/lib/node_modules/npm/node_modules/tar/package.json" }), // Nix mağazası -> platform
      vuln("CVE-2026-0011", "cross-spawn", "MEDIUM", 0, { PkgPath: "usr/lib/node_modules/npm/node_modules/cross-spawn/package.json" }), // taban katmanı kökü -> platform
      vuln("CVE-2026-0012", "next", "CRITICAL", 6, { PkgPath: "app/node_modules/next/package.json" }),   // uygulama -> müşteri
      vuln("CVE-2026-0013", "lodash", "HIGH", 6, { PkgPath: "app/node_modules/lodash/package.json" }),   // uygulama -> müşteri
      vuln("CVE-2026-0014", "left-pad", "LOW", 6),                // yol yok -> müşteri
      vuln("CVE-2026-0015", "evil", "HIGH", 6, { PkgPath: "usr/lib/node_modules/evil/package.json" }), // sonradan kurulan global -> müşteri
    ] },
  ],
};

// --- Atıf kuralı
const ctx = attributionContext(report, { buildPack: "nixpacks" });
assert.equal(ctx.nixpacks, true);
assert.equal(ctx.reliable, true);
assert.equal(ctx.baseBuiltAt, "2026-11-02T00:00:00.000Z", "taban tarihi = taban katmanlarının en yenisi");

const out = reduceTrivyReport(report, { buildPack: "nixpacks" });
// Müşteri: imagemagick(HIGH) + mystery(LOW) + next(CRIT) + lodash(HIGH) + left-pad(LOW) + evil(HIGH)
assert.deepEqual(out.counts, { critical: 1, high: 3, medium: 0, low: 2, unknown: 0 });
assert.deepEqual(out.cve_ids.sort(), ["CVE-2026-0003", "CVE-2026-0004", "CVE-2026-0012", "CVE-2026-0013", "CVE-2026-0014", "CVE-2026-0015"]);
// Platform: libssl3(CRIT) + curl(HIGH) + tar(HIGH) + cross-spawn(MED)
assert.equal(out.base.kind, "nixpacks");
assert.deepEqual(out.base.platform.counts, { critical: 1, high: 2, medium: 1, low: 0, unknown: 0 });
assert.deepEqual(out.base.platform.cve_ids.sort(), ["CVE-2026-0001", "CVE-2026-0002", "CVE-2026-0010", "CVE-2026-0011"]);
assert.ok(out.top_findings.every((f) => !out.base.platform.cve_ids.includes(f.cve)), "müşteri listesinde platform bulgusu yok");
// Toplam korunur: hiçbir bulgu kaybolmaz
const total = (c) => Object.values(c).reduce((a, b) => a + b, 0);
assert.equal(total(out.counts) + total(out.base.platform.counts), 10);

// --- Nixpacks olmayan uygulamalar değişmez
for (const buildPack of ["dockerfile", "railpack", "static", null, undefined]) {
  const plain = reduceTrivyReport(report, { buildPack });
  assert.equal(plain.base.kind, null, `${buildPack}: platform atfı yok`);
  assert.equal(total(plain.counts), 10, `${buildPack}: tüm bulgular müşteride`);
  assert.equal(plain.base.platform.fixable_count, 0);
}
assert.deepEqual(reduceTrivyReport(report).counts, reduceTrivyReport(report, { buildPack: "dockerfile" }).counts);
// build_pack nixpacks ama imajda Nixpacks izi yok -> sahiplik kanıtlanamaz, her şey müşteri
const noTrace = structuredClone(report);
noTrace.Metadata.ImageConfig.config.Env = ["PATH=/usr/bin"];
noTrace.Metadata.ImageConfig.history = history.map((h) => ({ ...h, created_by: h.created_by.replace(/nixpacks|nix-env|nix-collect-garbage/g, "x") }));
assert.equal(reduceTrivyReport(noTrace, { buildPack: "nixpacks" }).base.kind, null);

// --- Güvenilmez katman verisi: OS paketleri müşteri sayılır, yalnız Nix mağaza yolu platformdur
const broken = structuredClone(report);
broken.Metadata.ImageConfig.rootfs.diff_ids = diffIds.slice(0, 3);
const degraded = reduceTrivyReport(broken, { buildPack: "nixpacks" });
assert.equal(degraded.base.reliable, false);
assert.deepEqual(degraded.base.platform.cve_ids, ["CVE-2026-0010"]);
assert.equal(layerMap(broken).reliable, false);
// Sınır bulunamazsa (ilk Nixpacks adımı ilk katman) OS paketleri müşteri
const noBoundary = structuredClone(report);
noBoundary.Metadata.ImageConfig.history[0].created_by = "COPY .nixpacks/x.nix .nixpacks/";
assert.equal(reduceTrivyReport(noBoundary, { buildPack: "nixpacks" }).base.platform.cve_ids.includes("CVE-2026-0001"), false);

// --- Müşteri görünümleri
const row = {
  image_tag: "a:b", commit_sha: null, scanner: "trivy", scanner_version: "0.58.1", scanned_at: "2026-11-18T00:00:00Z",
  critical_count: out.counts.critical, high_count: out.counts.high, medium_count: out.counts.medium, low_count: out.counts.low,
  unknown_count: out.counts.unknown, fixable_count: out.fixable_count, top_findings: out.top_findings, base_kind: "nixpacks",
  // sızmaması gereken yönetici sütunları satırda olsa bile görünüme girmez
  platform_counts: out.base.platform.counts, platform_top_findings: out.base.platform.top_findings, platform_cve_ids: out.base.platform.cve_ids,
};
const customerView = scanView(row);
assert.deepEqual(customerView.platform_layer, { managed: true, note: PLATFORM_LAYER_NOTE });
assert.equal(PLATFORM_LAYER_NOTE, "Platform katmanı (derleme tabanı) DeployVera tarafından düzenli güncellenir");
const customerJson = JSON.stringify(customerView);
for (const cve of out.base.platform.cve_ids) assert.ok(!customerJson.includes(cve), `müşteri API'sinde ${cve} yok`);
assert.equal(scanView({ ...row, base_kind: null }).platform_layer, null, "Nixpacks dışı imajda satır yok");
const veyra = toSecurity(row);
assert.deepEqual(veyra.platformLayer, { managed: true, note: PLATFORM_LAYER_NOTE });
const veyraJson = JSON.stringify(veyra);
for (const cve of out.base.platform.cve_ids) assert.ok(!veyraJson.includes(cve), `Veyra get_security'de ${cve} yok`);
assert.ok(!("platformLayer" in toSecurity({ ...row, base_kind: null })));
// Yönetici görünümü tam veriyi taşır
const adminView = platformView({ ...row, base_built_at: "2026-11-02T00:00:01Z", attribution_version: 1, attribution_reliable: true, platform_fixable_count: 4 });
assert.deepEqual(adminView.counts, out.base.platform.counts);
assert.deepEqual(adminView.cve_ids, out.base.platform.cve_ids);
assert.equal(platformView({ ...row, base_kind: null }), null);

console.log("image-scan-attribution smoke ok");
