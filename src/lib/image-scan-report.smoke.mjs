import assert from "node:assert/strict";
import { reduceTrivyReport, profileFromReport, isSafePackageName } from "./image-scan-report.js";

const vuln = (id, pkg, installed, fixed, severity) => ({ VulnerabilityID: id, PkgName: pkg, InstalledVersion: installed, FixedVersion: fixed, Severity: severity, Title: "ignored text", Description: "ignored" });
const report = {
  Metadata: { ImageConfig: { config: { Env: ["PATH=/usr/bin", "NODE_VERSION=18.20.4"] } } },
  Results: [
    { Target: "alpine 3.20", Class: "os-pkgs", Type: "alpine", Packages: [{ Name: "busybox", Version: "1.36" }],
      Vulnerabilities: [vuln("CVE-2024-0001", "busybox", "1.36", "1.36.1-r2", "HIGH"), vuln("CVE-2024-0002", "musl", "1.2", "", "LOW")] },
    { Target: "Node.js", Class: "lang-pkgs", Type: "node-pkg", Packages: [
        { Name: "next", Version: "13.4.0" }, { Name: "react", Version: "18.2.0" }, { Name: "express", Version: "4.17.1" },
        { Name: "@acme/private-ui", Version: "1.0.0" }, { Name: "sample-app", Version: "1.0.0" }, { Name: "lodash", Version: "4.17.20" }],
      Vulnerabilities: [
        vuln("CVE-2024-1000", "next", "13.4.0", "13.5.1, 14.0.0", "CRITICAL"),
        vuln("CVE-2024-1000", "next", "13.4.0", "13.5.1", "CRITICAL"), // yinelenen
        vuln("CVE-2024-2000", "lodash", "4.17.20", "4.17.21", "MEDIUM"),
        vuln("not-an-id", "x", "1", "2", "HIGH"),
        vuln("CVE-2024-3000", "express", "4.17.1", "4.19.2", "WEIRD") ] },
  ],
};

const out = reduceTrivyReport(report, { excluded: ["sample-app"] });
assert.deepEqual(out.counts, { critical: 1, high: 1, medium: 1, low: 1, unknown: 1 });
assert.equal(out.fixable_count, 4);
assert.equal(out.top_findings[0].cve, "CVE-2024-1000");
assert.equal(out.top_findings[0].fixed, "13.5.1");
assert.deepEqual(Object.keys(out.top_findings[0]).sort(), ["cve", "fixed", "installed", "pkg", "severity"]);
assert.ok(out.top_findings.every((finding) => finding.fixed), "yalnızca düzeltmesi olanlar");
assert.ok(!JSON.stringify(out).includes("ignored"), "başlık/açıklama saklanmaz");
assert.equal(out.cve_ids.length, 5);
assert.equal(out.profile.framework, "next");
assert.equal(out.profile.framework_version, "13.4.0");
assert.equal(out.profile.project_type, "fullstack-web");
assert.equal(out.profile.language, "node");
assert.equal(out.profile.package_manager, "npm");
assert.equal(out.profile.node_version, "18.20.4");
const names = out.profile.key_dependencies.map((dep) => dep.name);
assert.ok(names.includes("react") && !names.includes("@acme/private-ui") && !names.includes("sample-app"));

// Sınırlar
const many = { Results: [{ Class: "os-pkgs", Vulnerabilities: Array.from({ length: 80 }, (_, i) => vuln(`CVE-2024-${String(i).padStart(4, "0")}`, `p${i}`, "1", "2", "LOW")) }] };
const capped = reduceTrivyReport(many);
assert.equal(capped.top_findings.length, 10);
assert.equal(capped.cve_ids.length, 50);
assert.equal(capped.counts.low, 80);
const bigDeps = { Results: [{ Class: "lang-pkgs", Type: "npm", Packages: Array.from({ length: 60 }, (_, i) => ({ Name: `pkg-${i}`, Version: "1.0.0" })) }] };
assert.equal(profileFromReport(bigDeps).key_dependencies.length, 20);

// Doğrudan bağımlılıklar önde, boş/geçersiz rapor
const rel = { Results: [{ Class: "lang-pkgs", Type: "npm", Target: "package-lock.json", Packages: [
  { Name: "zzz-transitive", Version: "1.0.0", Relationship: "indirect" }, { Name: "aaa-direct", Version: "2.0.0", Relationship: "direct" }] }] };
assert.equal(profileFromReport(rel).key_dependencies[0].name, "aaa-direct");
assert.equal(profileFromReport(rel).package_manager, "npm");
assert.deepEqual(reduceTrivyReport({ Results: null === 1 ? [] : undefined }).counts, { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 });
assert.throws(() => reduceTrivyReport(null), TypeError);
assert.ok(isSafePackageName("@nestjs/core") && !isSafePackageName("@acme/x") && !isSafePackageName("Bad Name!"));
console.log("image-scan-report smoke ok");
