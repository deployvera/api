import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const sql = await readFile(new URL("../../db/221_net_revenue_months.sql", import.meta.url), "utf8");
const code = sql.split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n");

assert.match(code, /CREATE OR REPLACE FUNCTION admin_revenue_months_net\(p_months integer DEFAULT 12\)/);
assert.match(code, /tax_total numeric, fee_estimate numeric/, "KDV toplamı ve tahmini komisyon döner");
assert.match(code, /NOT i\.is_sandbox[\s\S]*NOT i\.is_free_discount[\s\S]*i\.total > 0/, "sandbox, bedelsiz ve sıfır tutarlı faturalar sayılmaz");
assert.match(code, /IN \('USD', 'EUR'\)[\s\S]*\* 0\.05 \+ count\(\*\) \* 0\.50/, "komisyon yalnız USD/EUR için %5 + 50 sent");
assert.match(code, /REVOKE ALL ON FUNCTION admin_revenue_months_net\(integer\) FROM PUBLIC;/);
assert.match(code, /GRANT EXECUTE ON FUNCTION admin_revenue_months_net\(integer\) TO hosting_app;/);
assert.ok(!/\b(DROP|TRUNCATE|DELETE|UPDATE)\b/i.test(code), "yıkıcı ifade yok; eski fonksiyon dokunulmaz");

const admin = await readFile(new URL("./admin.js", import.meta.url), "utf8");
assert.match(admin, /FROM admin_revenue_months_net\(\$\{months\}\)/, "API yeni fonksiyonu okur");
console.log("✓ net gelir: KDV ve tahmini komisyon sütunları, dar yetki, yıkıcı ifade yok");
