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
