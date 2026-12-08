import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const dockerfile = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");
const cmd = dockerfile.split("\n").find((line) => line.startsWith("CMD "));
// API süreci veritabanı sahibi kimlik bilgilerini miras almamalı; migration onlara sahip kalır.
assert.match(cmd, /node scripts\/migrate-remote\.mjs && exec env -u DB_OWNER_USER -u DB_OWNER_PASSWORD node --import \.\/src\/instrument\.js src\/index\.js/);
// Uygulama kodu (src) DB_OWNER_* okumamalı; yalnız testler/migration okuyabilir.
const offenders = [];
const walk = (dir) => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
  const full = path.join(dir, entry.name);
  if (entry.isDirectory()) walk(full);
  else if (/\.js$/.test(entry.name) && /DB_OWNER_(?:USER|PASSWORD)/.test(fs.readFileSync(full, "utf8"))) offenders.push(full);
} };
walk(path.join(root, "src"));
assert.deepEqual(offenders, [], `src DB_OWNER_* okuyor: ${offenders}`);
console.log("PASS: API süreci DB_OWNER_USER/PASSWORD olmadan başlar; src bunları okumaz");
