// postgres.js'te ${JSON.stringify(x)}::jsonb çift kodlanır (sütunda JSON metni kalır). Doğrusu ::text::jsonb ya da sql.json().
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

const root = new URL("../", import.meta.url).pathname;
const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (/\.js$/.test(name)) files.push(path);
  }
})(root);

const bad = [];
for (const file of files) {
  readFileSync(file, "utf8").split("\n").forEach((line, i) => {
    if (/^\s*(\/\/|\*)/.test(line)) return;
    if (/JSON\.stringify\(.*\)[^`]*\}\s*::jsonb/.test(line) && !/::text::jsonb/.test(line)) bad.push(`${file.replace(root, "src/")}:${i + 1}`);
  });
}
assert.deepEqual(bad, [], `Çift kodlanan jsonb yazıcıları (::text::jsonb kullan): ${bad.join(", ")}`);
console.log("jsonb-encoding smoke ok");
