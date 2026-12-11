// Guard: db/*.sql içinde çağrılan app_* yardımcı fonksiyonları bir yerde tanımlı olmalı.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[2] ?? new URL("../../db", import.meta.url).pathname;
const files = readdirSync(dir).filter((f) => f.endsWith(".sql"));
const text = files.map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
const defined = new Set([...text.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(app_\w+)\s*\(/gi)].map((m) => m[1]));
const called = new Set([...text.matchAll(/\b(app_\w+)\s*\(/g)].map((m) => m[1]));
const missing = [...called].filter((n) => !defined.has(n));
assert.deepEqual(missing, [], `tanımsız app_* fonksiyonu: ${missing.join(", ")}`);
console.log(`✓ ${called.size} app_* fonksiyonu tanımlı`);

// Guard: bir faturalama seçicisinin SON tanımı (numara sırasına göre) kritik filtreleri kaybetmemeli.
// 155 billing_services_due'yu yeniden yaratırken is_complimentary_grant filtresini düşürmüştü (235 ile düzeltildi).
const latestBody = (name) => {
  let body = null;
  for (const f of [...files].sort()) {
    const sqlText = readFileSync(join(dir, f), "utf8");
    for (const m of sqlText.matchAll(new RegExp(`CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+${name}\\s*\\([\\s\\S]*?\\n\\$\\$;`, "gi"))) body = { file: f, text: m[0] };
  }
  assert.ok(body, `${name} tanımı bulunamadı`);
  return body;
};
const required = {
  billing_services_due: [/s\.status\s*=\s*'ACTIVE'/, /s\.is_complimentary_grant\s+IS\s+NOT\s+TRUE/, /s\.payment_provider\s*<>\s*'PADDLE'/, /NOT EXISTS[\s\S]*i\.period_start\s*=\s*s\.period_ends_at/],
  billing_services_to_suspend: [/s\.payment_provider\s*<>\s*'PADDLE'/, /is_trial\s+IS\s+NOT\s+TRUE/i, /billing_kind\s*=\s*'RENEWAL'/i],
  complimentary_services_expired: [/is_complimentary_grant\s+IS\s+TRUE/],
};
for (const [name, patterns] of Object.entries(required)) {
  const { file, text: body } = latestBody(name);
  for (const p of patterns) assert.match(body, p, `${name} (son tanım: ${file}) ${p} filtresini kaybetmiş`);
}
console.log(`✓ ${Object.keys(required).length} faturalama seçicisinin son tanımı kritik filtreleri koruyor`);
