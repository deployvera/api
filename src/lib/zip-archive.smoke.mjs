// ZIP güvenlik smoke testi: kötü niyetli/bozuk arşivler reddedilir, geçerli arşiv yalnız geçici kökün altına yazılır.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { DEFAULT_ZIP_LIMITS, extractZip, parseZip, ZipError } from "./zip-archive.js";
import { buildZip, localRecord, simpleZip } from "./zip-fixtures.mjs";

const base = await mkdtemp(path.join(os.tmpdir(), "zip-smoke-"));
const results = [];
let counter = 0;

/** Arşivi `base/<n>/dest` altına açar; hata kodunu ve dışarıya (base/<n>) hiçbir şey yazılmadığını döndürür. */
async function attempt(zip, limits = DEFAULT_ZIP_LIMITS) {
  const sandbox = path.join(base, String((counter += 1)));
  const destination = path.join(sandbox, "dest");
  try {
    const stats = await extractZip(zip, destination, limits);
    return { ok: true, stats, sandbox, destination };
  } catch (error) {
    assert.ok(error instanceof ZipError, `beklenmeyen hata: ${error?.stack}`);
    const outside = (await readdir(sandbox).catch(() => [])).filter((name) => name !== "dest");
    assert.deepEqual(outside, [], "kök dışına hiçbir şey yazılmamalı");
    return { ok: false, code: error.code, status: error.status, sandbox, destination };
  }
}
async function rejects(label, zip, code, limits) {
  const result = await attempt(zip, limits);
  assert.equal(result.ok, false, `${label}: reddedilmeliydi`);
  assert.equal(result.code, code, `${label}: ${result.code} != ${code}`);
  results.push(`${label} -> ${code}`);
}

const SMALL = { ...DEFAULT_ZIP_LIMITS, maxArchiveBytes: 2 * 1024 * 1024, maxExpandedBytes: 1024 * 1024, maxFileBytes: 1024 * 1024, maxEntries: 10 };

// --- Geçerli arşiv -----------------------------------------------------------------------------------------------
{
  const zip = buildZip([
    { name: "proje/", data: "" },
    { name: "proje/package.json", data: '{"name":"x","scripts":{"start":"node a.js"}}' },
    { name: "proje/src/", data: "" },
    { name: "proje/src/a.js", data: "console.log(1)\n".repeat(50), method: 8 },
    { name: "proje/run.sh", data: "#!/bin/sh\n", method: 0, mode: 0o104755 },
    { name: "proje/.gitignore", data: "dist/\n" },
    { name: "proje/.github/workflows/ci.yml", data: "name: ci\n" },
    { name: "proje/boş.txt", data: "" },
    { name: "__MACOSX/proje/._a.js", data: "junk" },
    { name: "proje/.DS_Store", data: "junk" },
  ]);
  const result = await attempt(zip);
  assert.equal(result.ok, true);
  assert.deepEqual((await readdir(result.destination)).sort(), [".github", ".gitignore", "boş.txt", "package.json", "run.sh", "src"], "tek üst klasör soyulur, çöp atılır");
  assert.equal((await readFile(path.join(result.destination, "src/a.js"), "utf8")).length, 15 * 50);
  assert.equal((await stat(path.join(result.destination, "run.sh"))).mode & 0o7777, 0o755, "setuid bayrağı taşınmaz, yürütme biti korunur");
  assert.equal((await stat(path.join(result.destination, "package.json"))).mode & 0o7777, 0o644);
  assert.equal(result.stats.files, 6);
  results.push("geçerli arşiv açıldı (sarmalayıcı klasör soyuldu, __MACOSX/.DS_Store atıldı, 0755/0644)");
}

// --- Yol saldırıları ---------------------------------------------------------------------------------------------
for (const [label, name] of [
  ["path traversal ../", "../evil.txt"], ["path traversal gömülü", "a/../../evil.txt"], ["path traversal uç", "a/.."],
  ["mutlak yol", "/etc/cron.d/evil"], ["ters eğik çizgi", "a\\b.txt"], ["ters eğik çizgi traversal", "..\\evil.txt"],
  ["sürücü harfi", "C:/Windows/evil.txt"], ["sürücü harfi ters", "C:\\evil.txt"], ["NUL baytı", "a\u0000b.txt"], ["kontrol karakteri", "a\nb.txt"],
  ["nokta segmenti", "./a.txt"], ["çift eğik çizgi", "a//b.txt"], ["RTL geçersiz kılma", "a\u202etxt.exe"],
]) await rejects(label, simpleZip([["ok.txt", "x"], [name, "x"]]), "ZIP_UNSAFE_PATH");
await rejects("UTF-8 olmayan ad", buildZip([{ name: Buffer.from([0x61, 0xff, 0xfe, 0x2e, 0x74]), data: "x" }]), "ZIP_UNSAFE_PATH");
await rejects(".git dizini", simpleZip([[".git/config", "[core]"], ["a.txt", "x"]]), "ZIP_FORBIDDEN_ENTRY");
await rejects(".GIT (büyük harf, iç dizin)", simpleZip([["a/.GIT/hooks/pre-commit", "#!/bin/sh"]]), "ZIP_FORBIDDEN_ENTRY");
await rejects(".git dizin girdisi", buildZip([{ name: ".git/", data: "" }, { name: "a.txt", data: "x" }]), "ZIP_FORBIDDEN_ENTRY");
await rejects("derinlik sınırı", simpleZip([[`${Array.from({ length: 25 }, (_, i) => `d${i}`).join("/")}/f.txt`, "x"]]), "ZIP_UNSAFE_PATH");
await rejects("segment uzunluğu", simpleZip([[`${"a".repeat(256)}.txt`, "x"]]), "ZIP_UNSAFE_PATH");
await rejects("yol uzunluğu", simpleZip([[`${Array.from({ length: 12 }, () => "b".repeat(100)).join("/")}/f.txt`, "x"]]), "ZIP_UNSAFE_PATH");
{ // .gitignore / .github / .gitattributes meşru kalır
  const ok = await attempt(simpleZip([[".gitignore", "x"], [".gitattributes", "y"], [".github/a.yml", "z"]]));
  assert.equal(ok.ok, true);
  results.push(".gitignore/.gitattributes/.github kabul edilir (yalnız .git reddedilir)");
}

// --- Çift ve çakışan girdiler ------------------------------------------------------------------------------------
await rejects("çift girdi", simpleZip([["a.txt", "1"], ["a.txt", "2"]]), "ZIP_DUPLICATE_ENTRY");
await rejects("büyük/küçük harf çakışması", simpleZip([["Readme.md", "1"], ["README.MD", "2"]]), "ZIP_DUPLICATE_ENTRY");
await rejects("Unicode NFC/NFD çakışması", simpleZip([["caf\u00e9.txt", "1"], ["cafe\u0301.txt", "2"]]), "ZIP_DUPLICATE_ENTRY");
await rejects("dosya sonra dizin olarak", simpleZip([["a", "1"], ["a/b.txt", "2"]]), "ZIP_DUPLICATE_ENTRY");
await rejects("dizin sonra dosya olarak", simpleZip([["a/b.txt", "2"], ["a", "1"]]), "ZIP_DUPLICATE_ENTRY");
await rejects("çift dizin girdisi", buildZip([{ name: "d/", data: "" }, { name: "d/", data: "" }, { name: "f", data: "x" }]), "ZIP_DUPLICATE_ENTRY");
await rejects("dizin girdisi dosyayla aynı yol", buildZip([{ name: "x", data: "1" }, { name: "x/", data: "" }]), "ZIP_DUPLICATE_ENTRY");

// --- Sembolik bağlantı / özel dosya ------------------------------------------------------------------------------
await rejects("sembolik bağlantı", buildZip([{ name: "link", data: "/etc/passwd", mode: 0o120777 }, { name: "a", data: "x" }]), "ZIP_SYMLINK");
await rejects("sembolik bağlantı (sıkıştırılmamış)", buildZip([{ name: "a", data: "x" }, { name: "l", data: "../../x", method: 0, mode: 0o120755 }]), "ZIP_SYMLINK");
await rejects("sembolik bağlantı (macOS ana bilgisayar kodu)", buildZip([{ name: "l", data: "x", mode: 0o120755, host: 19 }]), "ZIP_SYMLINK");
await rejects("Windows yeniden ayrıştırma noktası", buildZip([{ name: "l", data: "x", host: 0, dosAttributes: 0x420 }]), "ZIP_SYMLINK");
await rejects("FIFO özel dosyası", buildZip([{ name: "p", data: "", mode: 0o010644 }]), "ZIP_SPECIAL_FILE");
await rejects("aygıt dosyası", buildZip([{ name: "dev", data: "", mode: 0o060644 }]), "ZIP_SPECIAL_FILE");

// --- Şifreli, zip64, çok parçalı, desteklenmeyen -----------------------------------------------------------------
await rejects("şifreli (bayrak 0)", buildZip([{ name: "a", data: "x", flags: 0x0001 }]), "ZIP_ENCRYPTED");
await rejects("güçlü şifreleme (bayrak 6)", buildZip([{ name: "a", data: "x", flags: 0x0041 }]), "ZIP_ENCRYPTED");
await rejects("AES yöntemi 99", buildZip([{ name: "a", data: "x", method: 99, rawData: Buffer.from("x") }]), "ZIP_ENCRYPTED");
await rejects("AES ek alanı 0x9901", buildZip([{ name: "a", data: "x", extra: Buffer.from([0x01, 0x99, 0x00, 0x00]) }]), "ZIP_ENCRYPTED");
await rejects("yerel başlıkta şifre bayrağı", (() => { const z = simpleZip([["a", "x"]]); z.writeUInt16LE(1, 6); return z; })(), "ZIP_ENCRYPTED");
await rejects("zip64 ek alanı", buildZip([{ name: "a", data: "x", extra: Buffer.concat([Buffer.from([0x01, 0x00, 0x08, 0x00]), Buffer.alloc(8)]) }]), "ZIP_UNSUPPORTED");
await rejects("zip64 boyut işareti", buildZip([{ name: "a", data: "x", size: 0xffffffff }]), "ZIP_UNSUPPORTED");
await rejects("zip64 EOCD bulucusu", simpleZip([["a", "x"]], { zip64Locator: true }), "ZIP_UNSUPPORTED");
await rejects("zip64 girdi sayısı 0xFFFF", simpleZip([["a", "x"]], { eocd: { total: 0xffff, entriesOnDisk: 0xffff } }), "ZIP_UNSUPPORTED");
await rejects("zip64 dizin ofseti", simpleZip([["a", "x"]], { eocd: { offset: 0xffffffff } }), "ZIP_UNSUPPORTED");
await rejects("çok parçalı (disk no)", simpleZip([["a", "x"]], { eocd: { disk: 1 } }), "ZIP_UNSUPPORTED");
await rejects("çok parçalı (dizin diski)", simpleZip([["a", "x"]], { eocd: { centralDisk: 2 } }), "ZIP_UNSUPPORTED");
await rejects("çok parçalı (diskteki girdi sayısı)", simpleZip([["a", "x"], ["b", "y"]], { eocd: { entriesOnDisk: 1 } }), "ZIP_UNSUPPORTED");
await rejects("girdi başka diskte", buildZip([{ name: "a", data: "x", disk: 1 }]), "ZIP_UNSUPPORTED");
await rejects("bzip2 yöntemi", buildZip([{ name: "a", data: "x", method: 12, rawData: Buffer.from("x") }]), "ZIP_UNSUPPORTED");

// --- Zip bombası, boyut ve sayı sınırları -----------------------------------------------------------------------
{
  const zeros = Buffer.alloc(40 * 1024 * 1024); // 40 MiB sıfır -> ~40 KB (oran ~1000)
  const bomb = buildZip([{ name: "bomb.bin", data: zeros }]);
  assert.ok(bomb.length < 100 * 1024, `bomba küçük olmalı (${bomb.length})`);
  await rejects("zip bombası (oran 1000+, varsayılan sınırlar)", bomb, "ZIP_RATIO_TOO_HIGH");
  await rejects("zip bombası (dosya başına sınır)", buildZip([{ name: "b.bin", data: Buffer.alloc(60 * 1024 * 1024, 7) }]), "ZIP_EXPANDED_TOO_LARGE");
}
await rejects("oran sınırı (küçük sınırlarla)", buildZip([{ name: "z", data: Buffer.alloc(900_000) }]), "ZIP_RATIO_TOO_HIGH", SMALL);
await rejects("yalan söyleyen boyut: bildirilen küçük, gerçek çıktı büyük", buildZip([{ name: "lie.bin", data: Buffer.alloc(900_000, 1), size: 100 }]), "ZIP_EXPANDED_TOO_LARGE", SMALL);
await rejects("yalan söyleyen boyut: bildirilen büyük, gerçek çıktı küçük", buildZip([{ name: "lie.bin", data: "kısa", size: 5000 }]), "ZIP_CORRUPT", SMALL);
await rejects("toplam açılmış boyut sınırı", buildZip(Array.from({ length: 6 }, (_, i) => ({ name: `f${i}.txt`, data: Buffer.from(Array.from({ length: 200_000 }, (_, j) => (j * 31 + i * 7 + (j >> 3)) & 255)), method: 0 }))), "ZIP_EXPANDED_TOO_LARGE", SMALL);
await rejects("dosya sayısı sınırı", buildZip(Array.from({ length: 11 }, (_, i) => ({ name: `f${i}.txt`, data: "x" }))), "ZIP_TOO_MANY_FILES", SMALL);
await rejects("EOCD sahte dosya sayısı", simpleZip([["a", "x"]], { eocd: { total: 9999, entriesOnDisk: 9999 } }), "ZIP_TOO_MANY_FILES");
{
  const result = await attempt(Buffer.alloc(51 * 1024 * 1024));
  assert.equal(result.code, "ZIP_TOO_LARGE");
  assert.equal(result.status, 413);
  results.push("çok büyük arşiv (51 MiB > 50 MiB) -> ZIP_TOO_LARGE (413)");
}

// --- Yapısal bozukluklar -----------------------------------------------------------------------------------------
{ // B'nin yerel kaydı A'nın ek alanına gömülü: aynı baytlar iki girdiye ait (overlap bombası tekniği)
  const embedded = localRecord("b.txt", "gömülü");
  const extra = Buffer.concat([Buffer.from([0x77, 0x77, embedded.length & 255, embedded.length >> 8]), embedded]);
  const aNameLength = Buffer.byteLength("a.txt");
  await rejects("örtüşen girdiler (overlap bombası)", buildZip([
    { name: "a.txt", data: "ana", extra },
    { name: "b.txt", data: "gömülü", method: 0, localOffset: 30 + aNameLength + 4, crc: undefined },
  ]), "ZIP_INVALID");
}
await rejects("yerel başlık adı farklı", buildZip([{ name: "a.txt", data: "x", localName: "b.txt" }]), "ZIP_INVALID");
await rejects("CRC uyuşmuyor", buildZip([{ name: "a.txt", data: "x", crc: 12345 }]), "ZIP_CORRUPT");
await rejects("bozuk deflate akışı", buildZip([{ name: "a.txt", data: "xyz", rawData: Buffer.from([0xff, 0xff, 0xff, 0xff]), compressedSize: 4 }]), "ZIP_CORRUPT");
await rejects("EOCD sonrası artık veri", simpleZip([["a", "x"]], { trailing: Buffer.from("PK\u0005\u0006junk") }), "ZIP_INVALID");
await rejects("kesik arşiv", simpleZip([["a", "x"]]).subarray(0, 20), "ZIP_INVALID");
await rejects("rastgele bayt", Buffer.from(Array.from({ length: 4000 }, (_, i) => (i * 131 + 7) & 255)), "ZIP_INVALID");
await rejects("boş arşiv", buildZip([]), "ZIP_EMPTY");
await rejects("yalnız dizinler", buildZip([{ name: "a/", data: "" }, { name: "a/b/", data: "" }]), "ZIP_EMPTY");
await rejects("dizin girdisinde veri", buildZip([{ name: "d/", data: "içerik", method: 0 }, { name: "f", data: "x" }]), "ZIP_INVALID");
await rejects("dizin ofseti kayık (önüne yapıştırılmış veri)", (() => { const z = simpleZip([["a", "x"]]); return Buffer.concat([Buffer.from("MZ-stub"), z]); })(), "ZIP_INVALID");
await rejects("merkezi dizin ofseti tutarsız", simpleZip([["a", "x"]], { eocd: { offset: 1 } }), "ZIP_INVALID");

// --- İç içe zip AÇILMAZ -----------------------------------------------------------------------------------------
{
  const inner = simpleZip([["gizli/iç.txt", "iç içerik"], ["../kaçış.txt", "x"]]);
  const outer = buildZip([{ name: "app.js", data: "x" }, { name: "assets/inner.zip", data: inner, method: 0 }]);
  const result = await attempt(outer);
  assert.equal(result.ok, true);
  assert.deepEqual((await readdir(result.destination)).sort(), ["app.js", "assets"], "iç arşivin içeriği açılmaz");
  assert.deepEqual(await readdir(path.join(result.destination, "assets")), ["inner.zip"]);
  assert.ok((await readFile(path.join(result.destination, "assets/inner.zip"))).equals(inner), "iç zip bayt bayt aynı kalır");
  assert.equal((await readdir(result.sandbox)).includes("kaçış.txt"), false);
  results.push("iç içe zip açılmaz (sıradan dosya olarak kalır, içindeki ../ girdisi hiçbir yere yazılmaz)");
}

// --- parseZip yan etkisizdir -------------------------------------------------------------------------------------
assert.equal(parseZip(simpleZip([["a/b.txt", "x"]])).length, 1);

await rm(base, { recursive: true, force: true });
for (const line of results) console.log(`✓ ${line}`);
console.log(`✓ zip-archive: ${results.length} senaryo`);
