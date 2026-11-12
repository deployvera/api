import assert from "node:assert/strict";
import { detectDeployment, gatherDetectionInputs, decodeContentPayload } from "./repository-detection.js";
import {
  parseDotenv, portFromEnvFiles, portFromPackageScripts, frameworkPort, resolvePort, validPort, MAX_ENV_FILE_BYTES,
} from "./repository-port.js";

const files = (...names) => names.map((name) => ({ name, type: "file" }));
const SECRET = "SENTINEL_SECRET_VALUE_9f3a";

// --- validPort ---
{
  for (const [input, expected] of [["3000", 3000], [" 8080 ", 8080], ["1", 1], ["65535", 65535], ["0", null], ["65536", null], ["70000", null],
    ["22", null], ["25", null], ["abc", null], ["", null], ["-1", null], ["30.5", null], ["${APP_PORT}", null], ["3000abc", null], [null, null], [undefined, null], ["123456", null]]) {
    assert.equal(validPort(input), expected, String(input));
  }
}

// --- parseDotenv: sözdizimi ---
{
  const text = [
    "# yorum", "", "PORT=3000", "export APP_NAME=demo", 'QUOTED="hello # not a comment"', "SINGLE='x y'",
    "BLANK=", "SPACED = 5", "INLINE=value # comment", "CRLF=1", "  INDENTED=2", "export   EXPORTED=3",
  ].join("\r\n");
  const parsed = parseDotenv(text);
  assert.deepEqual(parsed.names, ["PORT", "APP_NAME", "QUOTED", "SINGLE", "BLANK", "SPACED", "INLINE", "CRLF", "INDENTED", "EXPORTED"]);
  assert.deepEqual(parsed.ports, { PORT: 3000 });
  // BOM, yalnız \r satır sonları
  assert.deepEqual(parseDotenv("﻿PORT=4000\rA=1").names, ["PORT", "A"]);
  assert.equal(parseDotenv("﻿PORT=4000").ports.PORT, 4000);
  // tırnaklı port ve satır içi yorum
  assert.equal(parseDotenv('PORT="8080"').ports.PORT, 8080);
  assert.equal(parseDotenv("PORT='8080' # note").ports.PORT, 8080);
  assert.equal(parseDotenv("PORT=8080 # note").ports.PORT, 8080);
  assert.equal(parseDotenv("PORT=8080#glued").ports.PORT, undefined);
  // yorum satırındaki atama sayılmaz
  assert.deepEqual(parseDotenv("#PORT=3000\n  # A=1\n").names, []);
  // = olmayan satırlar yok sayılır
  assert.deepEqual(parseDotenv("JUSTWORD\nA=1").names, ["A"]);
}

// --- parseDotenv: port anahtarları, çiftler, geçersiz değerler ---
{
  assert.deepEqual(parseDotenv("PORT=3000\nPORT=4000").ports, { PORT: 4000 }, "tekrarlı anahtar: sonuncusu geçerli (dotenv)");
  assert.deepEqual(parseDotenv("PORT=abc\nPORT=3000").ports, { PORT: 3000 });
  assert.deepEqual(parseDotenv("PORT=3000\nPORT=abc").ports, {}, "sonuncu geçersizse eski değere dönülmez");
  assert.deepEqual(parseDotenv("PORT=${APP_PORT}\nAPP_PORT=5000").ports, { APP_PORT: 5000 });
  assert.deepEqual(parseDotenv("PORT=abc").ports, {});
  assert.deepEqual(parseDotenv("PORT=70000").ports, {});
  assert.deepEqual(parseDotenv("PORT=0").ports, {});
  assert.deepEqual(parseDotenv("PORT=22\nAPP_PORT=25").ports, {});
  assert.deepEqual(parseDotenv("PORT=\nAPP_PORT=").ports, {});
  assert.deepEqual(parseDotenv("port=3000").ports, {}, "anahtar büyük/küçük harf duyarlı");
  assert.deepEqual(parseDotenv("LISTEN_PORT=1\nWEB_PORT=2\nAPI_PORT=3\nHTTP_PORT=4\nSERVER_PORT=5\nAPP_PORT=6\nPORT=7").ports,
    { PORT: 7, APP_PORT: 6, SERVER_PORT: 5, HTTP_PORT: 4, API_PORT: 3, WEB_PORT: 2, LISTEN_PORT: 1 });
}

// --- parseDotenv: değişken adları ---
{
  const text = ["A.B=1", "A-B=1", "1ABC=1", "ÜNİ=1", "OK_1=1", "a b=1", `${"X".repeat(65)}=1`, `${"Y".repeat(64)}=1`, "ok_1=2", "OK_1=3", "<script>=1", "=novalue", " =x"].join("\n");
  const parsed = parseDotenv(text);
  assert.deepEqual(parsed.names, ["OK_1", "Y".repeat(64), "ok_1"], "yalnız güvenli tanımlayıcılar, 64 karakter sınırı, tekilleştirilmiş");
  const many = Array.from({ length: 200 }, (_, i) => `K${i}=v`).join("\n");
  assert.equal(parseDotenv(many).names.length, 60);
  assert.deepEqual(parseDotenv(many).names.slice(0, 3), ["K0", "K1", "K2"]);
}

// --- parseDotenv: çok satırlı tırnaklı değerler, ikili çöp, devasa dosya ---
{
  const pem = `KEY="-----BEGIN KEY-----\nNOT_A_NAME=${SECRET}\n-----END KEY-----"\nAFTER=1\nPORT=3000`;
  const parsed = parseDotenv(pem);
  assert.deepEqual(parsed.names, ["KEY", "AFTER", "PORT"], "çok satırlı değerin gövdesi değişken sayılmaz");
  assert.equal(JSON.stringify(parsed).includes(SECRET), false);
  // kapanmayan tırnak sonraki satırları yutmaz
  assert.deepEqual(parseDotenv('OPEN="never closed\nNEXT=1').names, ["OPEN", "NEXT"]);
  // ikili çöp ve NUL
  assert.deepEqual(parseDotenv("PORT=3000\u0000\u0001\u0002"), { names: [], ports: {} });
  assert.deepEqual(parseDotenv(Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x80]).toString("utf8")), { names: [], ports: {} });
  // devasa dosya: yok sayılır
  assert.deepEqual(parseDotenv(`PORT=3000\n${"A=1\n".repeat(20_000)}`), { names: [], ports: {} });
  assert.deepEqual(parseDotenv(`PORT=3000\n${"#".repeat(MAX_ENV_FILE_BYTES)}`), { names: [], ports: {} });
  // geçersiz tipler
  for (const bad of [null, undefined, 5, {}, [], ""]) assert.deepEqual(parseDotenv(bad), { names: [], ports: {} });
}

// --- package.json başlangıç betikleri ---
{
  const port = (scripts) => portFromPackageScripts({ scripts });
  assert.equal(port({ start: "next start --port 3001" }), 3001);
  assert.equal(port({ start: "next start --port=3002" }), 3002);
  assert.equal(port({ start: "next start -p 3003" }), 3003);
  assert.equal(port({ start: "vite preview -p=3004" }), 3004);
  assert.equal(port({ start: "PORT=3005 node server.js" }), 3005);
  assert.equal(port({ start: "cross-env NODE_ENV=production PORT=3006 node server.js" }), 3006);
  assert.equal(port({ start: "NODE_ENV=production PORT=3007 node server.js" }), 3007);
  assert.equal(port({ start: "node server.js", serve: "serve -s build --port 5000" }), 5000, "start yoksa serve");
  assert.equal(port({ start: "node a.js --port 4000", serve: "x --port 5000" }), 4000, "start önce");
  assert.equal(port({ start: "tsc -p tsconfig.json && node dist" }), null);
  assert.equal(port({ start: "node server.js --port $PORT" }), null);
  assert.equal(port({ start: "node server.js --port 0" }), null);
  assert.equal(port({ start: "node server.js --port 99999" }), null);
  assert.equal(port({ start: "node server.js --port 22" }), null);
  assert.equal(port({ start: "node server.js --port 3000abc" }), null);
  assert.equal(port({ dev: "vite --port 5173" }), null, "dev betiği sayılmaz");
  assert.equal(port({ start: 5 }), null);
  assert.equal(portFromPackageScripts(null), null);
  assert.equal(portFromPackageScripts({ scripts: "x" }), null);
  assert.equal(port({ start: `${"x ".repeat(400)}--port 3000` }), null, "500 karakterden sonrası okunmaz");
}

// --- framework varsayılanları ---
{
  for (const name of ["next", "nuxt", "express", "fastify", "koa", "hono", "@nestjs/core", "@remix-run/serve", "@sveltejs/kit"]) {
    assert.equal(frameworkPort({ manifest: { dependencies: { [name]: "1" } } }), 3000, name);
  }
  assert.equal(frameworkPort({ manifest: { devDependencies: { express: "5" } } }), 3000);
  assert.equal(frameworkPort({ manifest: { dependencies: { lodash: "1" } } }), null);
  assert.equal(frameworkPort({ composer: { require: { "laravel/framework": "^11" } } }), 8000);
  assert.equal(frameworkPort({ composer: { require: { "laravel/framework": "^11" } }, dockerfile: true }), null, "laravel Dockerfile varken tahmin edilmez");
  const py = (requirementsText) => frameworkPort({ requirementsText });
  assert.equal(py("Django==4.2\nrequests"), 8000);
  assert.equal(py("django>=4"), 8000);
  assert.equal(py("# c\nFlask==3.0"), 5000);
  assert.equal(py("fastapi[all]==0.1"), 8000);
  assert.equal(py("uvicorn"), 8000);
  assert.equal(py("flask\ngunicorn"), 5000);
  assert.equal(py("django\nflask"), 8000, "öncelik sırası: django");
  assert.equal(py("requests\nnumpy"), null);
  assert.equal(frameworkPort({ requirementsText: "django", dockerfile: true }), null);
  assert.equal(py("django\n".repeat(10_000)), null, "devasa requirements okunmaz");
  assert.equal(frameworkPort({}), null);
  assert.equal(frameworkPort({ manifest: { dependencies: { next: "1" } }, dockerfile: true }), 3000, "node paketi zaten okunmuş");
}

// --- öncelik: Dockerfile > env > package > framework; durağan site null ---
{
  const manifest = { scripts: { start: "node a.js --port 4000" }, dependencies: { express: "5" } };
  const envFiles = [{ name: ".env.example", text: "PORT=5000" }];
  assert.deepEqual(resolvePort({ dockerfilePort: 8080, envFiles, manifest }), { portHint: 8080, portSource: "dockerfile", portFile: null });
  assert.deepEqual(resolvePort({ envFiles, manifest }), { portHint: 5000, portSource: "env", portFile: ".env.example" });
  assert.deepEqual(resolvePort({ envFiles: [], manifest }), { portHint: 4000, portSource: "package", portFile: null });
  assert.deepEqual(resolvePort({ manifest: { dependencies: { express: "5" } } }), { portHint: 3000, portSource: "framework", portFile: null });
  assert.deepEqual(resolvePort({}), { portHint: null, portSource: null, portFile: null });
  assert.deepEqual(resolvePort({ dockerfilePort: 8080, envFiles, manifest, staticSite: true }), { portHint: null, portSource: null, portFile: null });
  // ilk dosyada port yoksa ikinciye bakılır ve dosya adı doğru bildirilir
  assert.deepEqual(portFromEnvFiles([{ name: ".env.example", text: "PORT=" }, { name: ".env.production", text: "APP_PORT=7000\nPORT=6000" }]), { port: 6000, file: ".env.production" });
  assert.equal(portFromEnvFiles([]), null);
  assert.equal(portFromEnvFiles(null), null);
}

// --- detectDeployment: uçtan uca, .env değerleri asla dönmez ---
{
  const detect = (input) => detectDeployment({ entries: [], ...input });
  const base = files("package.json", ".env.example");
  let d = detect({ entries: base, manifest: { dependencies: { express: "5" } }, envFiles: [{ name: ".env.example", text: `PORT=3100\nDATABASE_URL=${SECRET}\nAPI_KEY="${SECRET}"` }] });
  assert.equal(d.portHint, 3100);
  assert.equal(d.portSource, "env");
  assert.equal(d.portFile, ".env.example");
  assert.deepEqual(d.envNames, ["PORT", "DATABASE_URL", "API_KEY"]);
  assert.equal(d.envFile, ".env.example");
  assert.equal(JSON.stringify(d).includes(SECRET), false, "değerler yanıtta olmamalı");

  // Dockerfile EXPOSE en üstte
  d = detect({ entries: files("Dockerfile", ".env"), dockerfileText: "FROM x\nEXPOSE 9000", envFiles: [{ name: ".env", text: `PORT=3100\nTOKEN=${SECRET}` }] });
  assert.equal(d.portHint, 9000);
  assert.equal(d.portSource, "dockerfile");
  assert.deepEqual(d.envNames, ["PORT", "TOKEN"]);
  assert.equal(d.envFile, ".env");
  assert.equal(JSON.stringify(d).includes(SECRET), false);

  // Dockerfile EXPOSE yoksa env, sonra paket, sonra framework
  assert.equal(detect({ entries: files("Dockerfile"), dockerfileText: "FROM x", envFiles: [{ name: ".env", text: "PORT=3100" }] }).portSource, "env");
  assert.equal(detect({ entries: files("package.json"), manifest: { scripts: { start: "node x --port 4100" }, dependencies: { next: "15" } } }).portSource, "package");
  d = detect({ entries: files("package.json"), manifest: { dependencies: { next: "15" } } });
  assert.deepEqual([d.portHint, d.portSource, d.envFile, d.envNames], [3000, "framework", null, []]);
  d = detect({ entries: files("requirements.txt"), requirementsText: "Flask==3" });
  assert.deepEqual([d.portHint, d.portSource], [5000, "framework"]);
  d = detect({ entries: files("composer.json"), composer: { require: { "laravel/framework": "^11" } } });
  assert.deepEqual([d.portHint, d.portSource], [8000, "framework"]);
  d = detect({ entries: files("Dockerfile", "composer.json"), dockerfileText: "FROM x", composer: { require: { "laravel/framework": "^11" } } });
  assert.deepEqual([d.portHint, d.portSource], [null, null]);

  // Durağan site: port yok (panel 80 kullanır), ama değişken adları yine döner
  d = detect({ entries: files("index.html", ".env.example"), envFiles: [{ name: ".env.example", text: "PORT=3000\nSITE=x" }] });
  assert.equal(d.staticSite, true);
  assert.deepEqual([d.portHint, d.portSource, d.envNames], [null, null, ["PORT", "SITE"]]);
  d = detect({ entries: files("package.json"), manifest: { scripts: { build: "vite build", start: "vite preview --port 4173" }, devDependencies: { vite: "5" } } });
  assert.deepEqual([d.staticSite, d.portHint, d.portSource], [true, null, null]);

  // Boş / bozuk girdiler eski davranışı korur
  d = detect({});
  assert.deepEqual([d.portHint, d.portSource, d.portFile, d.envNames, d.envFile], [null, null, null, [], null]);
  d = detect({ envFiles: "oops", manifest: "x", requirementsText: 5 });
  assert.deepEqual([d.portHint, d.envNames], [null, []]);
  d = detect({ envFiles: [null, { name: ".env", text: 5 }, { name: ".env", text: "A=1" }] });
  assert.deepEqual(d.envNames, ["A"]);
  // İlk dosyada ad yoksa ikinci dosyanın adları ve dosya adı kullanılır
  d = detect({ envFiles: [{ name: ".env.example", text: "# yalnız yorum" }, { name: ".env.production", text: "B=1" }] });
  assert.deepEqual([d.envFile, d.envNames], [".env.production", ["B"]]);
}

// --- gatherDetectionInputs: env okuma planı ve boyut sınırları ---
{
  const reads = [];
  const store = { ".env.example": "A=1", ".env.sample": "B=1", ".env": `PORT=3000\nS=${SECRET}`, "requirements.txt": "flask" };
  const readText = async (name, maxEncoded) => { reads.push([name, maxEncoded]); return store[name] ?? null; };
  let out = await gatherDetectionInputs({ entries: files(".env", ".env.sample", ".env.example", "requirements.txt"), readText });
  assert.deepEqual(out.envFiles.map((f) => f.name), [".env.example", ".env.sample"], "öncelik sırası; en çok iki dosya");
  assert.equal(reads.filter(([name]) => name.startsWith(".env")).length, 2, ".env üçüncü sırada okunmaz");
  assert.equal(out.requirementsText, "flask");
  assert.ok(reads.filter(([name]) => name.startsWith(".env")).every(([, max]) => max === 43_692), "kodlanmış boyut sınırı");

  reads.length = 0;
  out = await gatherDetectionInputs({ entries: files(".env", "Dockerfile", "requirements.txt"), readText });
  assert.deepEqual(out.envFiles.map((f) => f.name), [".env"]);
  assert.equal(out.requirementsText, null, "Dockerfile varken requirements okunmaz");
  assert.ok(!reads.some(([name]) => name === "requirements.txt"));

  // yalnız normal dosyalar: dizin/symlink/submodule okunmaz
  reads.length = 0;
  out = await gatherDetectionInputs({ entries: [{ name: ".env", type: "dir" }, { name: ".env.example", type: "symlink" }, { name: ".env.sample", type: "submodule" }], readText });
  assert.deepEqual(out.envFiles, []);
  assert.deepEqual(reads, []);

  // 32KB üstü dosya okunmaz, sonraki aday kullanılır
  reads.length = 0;
  out = await gatherDetectionInputs({ entries: [{ name: ".env.example", type: "file", size: MAX_ENV_FILE_BYTES + 1 }, { name: ".env", type: "file", size: 20 }], readText });
  assert.deepEqual(out.envFiles.map((f) => f.name), [".env"]);
  assert.ok(!reads.some(([name]) => name === ".env.example"));
  // tam sınırdaki dosya okunur
  out = await gatherDetectionInputs({ entries: [{ name: ".env", type: "file", size: MAX_ENV_FILE_BYTES }], readText });
  assert.equal(out.envFiles.length, 1);
  // boyut bilinmiyorsa (GitLab) okuma sonrası kontrol: çözülmüş metin 32KB'ı aşarsa atılır
  out = await gatherDetectionInputs({ entries: files(".env"), readText: async () => "A=1\n".repeat(20_000) });
  assert.deepEqual(out.envFiles, []);
  // okunamayan (null) dosya listeye girmez
  out = await gatherDetectionInputs({ entries: files(".env.example", ".env"), readText: async (name) => (name === ".env" ? "Z=1" : null) });
  assert.deepEqual(out.envFiles.map((f) => f.name), [".env"]);
  // hata yayılır (çağıran detection: null yapar)
  await assert.rejects(gatherDetectionInputs({ entries: files(".env"), readText: async () => { throw new Error("boom"); } }), /boom/);

  // decodeContentPayload ile kodlanmış boyut sınırı
  const encoded = (text) => ({ encoding: "base64", content: Buffer.from(text).toString("base64") });
  assert.ok(decodeContentPayload(encoded("x".repeat(32_769)), 43_692) !== null, "kodlanmış sınır içinde ama bayt sınırı sonradan uygulanır");
  assert.equal(decodeContentPayload(encoded("x".repeat(60_000)), 43_692), null);
  const filtered = await gatherDetectionInputs({ entries: files(".env"), readText: async (name, max) => decodeContentPayload(encoded("x".repeat(32_769)), max) });
  assert.deepEqual(filtered.envFiles, [], "32KB'ı aşan çözülmüş metin atılır");
}

console.log("✓ repository port and env-name detection (dotenv parsing, port provenance, secret handling)");
