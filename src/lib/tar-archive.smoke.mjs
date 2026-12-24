// tar / tar.gz güvenlik smoke testi: kötü niyetli/bozuk arşivler reddedilir, geçerli arşiv yalnız geçici kökün altına yazılır.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { DEFAULT_ZIP_LIMITS, ZipError } from "./zip-archive.js";
import { extractTar, isGzip, isTar } from "./tar-archive.js";
import { buildTar, paxRecord, simpleTar, tarEntry } from "./tar-fixtures.mjs";

const base = await mkdtemp(path.join(os.tmpdir(), "tar-smoke-"));
const results = [];
let counter = 0;

/** Arşivi `base/<n>/dest` altına açar; kök (base/<n>) dışına ve geçici dosyaya hiçbir şey kalmadığını doğrular. */
async function attempt(archive, limits = DEFAULT_ZIP_LIMITS) {
  const sandbox = path.join(base, String((counter += 1)));
  const destination = path.join(sandbox, "dest");
  try {
    const stats = await extractTar(archive, destination, limits);
    return { ok: true, stats, sandbox, destination };
  } catch (error) {
    assert.ok(error instanceof ZipError, `beklenmeyen hata: ${error?.stack}`);
    const outside = (await readdir(sandbox).catch(() => [])).filter((name) => name !== "dest");
    assert.deepEqual(outside.filter((name) => !name.endsWith(".tar")), [], "kök dışına hiçbir şey yazılmamalı");
    return { ok: false, code: error.code, status: error.status };
  }
}
async function rejects(label, archive, code, limits) {
  const result = await attempt(archive, limits);
  assert.equal(result.ok, false, `${label}: reddedilmeliydi`);
  assert.equal(result.code, code, `${label}: ${result.code} != ${code}`);
  results.push(`${label} -> ${code}`);
}
const SMALL = { ...DEFAULT_ZIP_LIMITS, maxArchiveBytes: 2 * 1024 * 1024, maxExpandedBytes: 1024 * 1024, maxFileBytes: 1024 * 1024, maxEntries: 10 };
const gz = (buffer) => zlib.gzipSync(buffer);

// --- Geçerli arşivler ----------------------------------------------------------------------------------------------
{
  const tar = buildTar([
    { name: "./", type: "5" },
    { name: "./proje/", type: "5" },
    { name: "./proje/package.json", data: '{"name":"x"}' },
    { name: "./proje/src/", type: "5" },
    { name: "./proje/src/a.js", data: "console.log(1)\n".repeat(50) },
    { name: "./proje/run.sh", data: "#!/bin/sh\n", mode: 0o104755 },
    { name: "./proje/boş.txt", data: "" },
    { name: "./proje/.gitignore", data: "dist/\n" },
  ]);
  assert.ok(isTar(tar) && !isGzip(tar));
  for (const [label, archive] of [["tar", tar], ["tar.gz", gz(tar)]]) {
    const result = await attempt(archive);
    assert.ok(result.ok, `${label}: ${result.code}`);
    assert.equal(result.stats.files, 5, `${label}: dosya sayısı`);
    assert.equal(await readFile(path.join(result.destination, "package.json"), "utf8"), '{"name":"x"}');
    assert.equal((await stat(path.join(result.destination, "src/a.js"))).isFile(), true);
    const mode = (await stat(path.join(result.destination, "run.sh"))).mode;
    assert.equal(mode & 0o7000, 0, "setuid/setgid/sticky taşınmaz");
    assert.notEqual(mode & 0o100, 0, "çalıştırma biti korunur");
    assert.equal((await stat(path.join(result.destination, "package.json"))).mode & 0o111, 0);
    results.push(`geçerli ${label}: tek üst klasör soyulur, ./ öneki temizlenir, izinler güvenli`);
  }
  assert.ok(isGzip(gz(tar)) && !isTar(gz(tar)));
}
{
  const long = `${"d".repeat(60)}/${"e".repeat(60)}/dosya.txt`;
  const longDir = "d".repeat(60) + "/" + "e".repeat(60);
  const archive = buildTar([
    { name: "kisa.txt", data: "a" },
    { name: "x", type: "x", data: paxRecord("path", long) },
    { name: "PaxHeader", data: "pax" },
    { name: "L", type: "L", data: Buffer.from(`${long}2\0`) },
    { name: "longlink-adi", data: "gnu" },
    { name: "uzun.txt", prefix: longDir, data: "prefix" },
  ]);
  const result = await attempt(archive);
  assert.ok(result.ok, result.code);
  assert.equal(await readFile(path.join(result.destination, long), "utf8"), "pax");
  assert.equal(await readFile(path.join(result.destination, `${long}2`), "utf8"), "gnu");
  assert.equal(await readFile(path.join(result.destination, longDir, "uzun.txt"), "utf8"), "prefix");
  results.push("geçerli: PAX path, GNU uzun ad ve ustar prefix");
}
{
  const archive = buildTar([{ name: "a.txt", data: "x" }], { terminator: 0 });
  assert.ok((await attempt(archive)).ok, "sonlandırıcısız arşiv de bloğun sonunda biter");
  assert.ok((await attempt(gz(simpleTar([["a.txt", "x"], ["b/c.txt", "y"]])))).ok);
  results.push("geçerli: sonlandırıcı bloksuz ve çok klasörlü arşiv");
}

// --- Yol saldırıları -----------------------------------------------------------------------------------------------
for (const [label, name] of [
  ["../ kaçışı", "../evil.txt"], ["ortada ..", "a/../../evil.txt"], ["mutlak yol", "/etc/passwd"], ["ters eğik çizgi", "a\\b.txt"],
  ["sürücü harfi", "C:/x.txt"], ["NUL/kontrol karakteri", "a\u0001b.txt"], ["çift eğik çizgi", "a//b.txt"], ["bidi kontrol", "a\u202eb.txt"],
]) await rejects(`yol: ${label}`, simpleTar([[name, "x"]]), "ZIP_UNSAFE_PATH");
await rejects("yol: .git dizini", simpleTar([[".git/config", "x"]]), "ZIP_FORBIDDEN_ENTRY");
await rejects("yol: iç içe .GIT", simpleTar([["a/.GIT/hooks/pre-commit", "x"]]), "ZIP_FORBIDDEN_ENTRY");
await rejects("yol: PAX ile ../", buildTar([{ name: "x", type: "x", data: paxRecord("path", "../../evil") }, { name: "iyi.txt", data: "x" }]), "ZIP_UNSAFE_PATH");
await rejects("yol: GNU uzun adla ../", buildTar([{ name: "L", type: "L", data: Buffer.from("../../evil\0") }, { name: "iyi.txt", data: "x" }]), "ZIP_UNSAFE_PATH");
await rejects("yol: prefix ile ../", buildTar([{ name: "evil", prefix: "../..", data: "x" }]), "ZIP_UNSAFE_PATH");
await rejects("yol: çok derin", simpleTar([[`${"a/".repeat(30)}f.txt`, "x"]]), "ZIP_UNSAFE_PATH");
await rejects("yol: geçersiz UTF-8", buildTar([{ name: Buffer.from([0xff, 0xfe, 0x2e]), data: "x" }]), "ZIP_UNSAFE_PATH");
await rejects("yol: düzenli dosya adı eğik çizgiyle bitiyor", buildTar([{ name: "./", data: "x" }]), "ZIP_INVALID");

// --- Dosya türleri -------------------------------------------------------------------------------------------------
await rejects("tür: sembolik bağlantı", buildTar([{ name: "ln", type: "2", linkname: "/etc/passwd" }, { name: "a", data: "x" }]), "ZIP_SYMLINK");
await rejects("tür: sert bağlantı", buildTar([{ name: "a", data: "x" }, { name: "hl", type: "1", linkname: "a" }]), "ZIP_SYMLINK");
await rejects("tür: karakter aygıtı", buildTar([{ name: "dev", type: "3" }]), "ZIP_SPECIAL_FILE");
await rejects("tür: blok aygıtı", buildTar([{ name: "dev", type: "4" }]), "ZIP_SPECIAL_FILE");
await rejects("tür: fifo", buildTar([{ name: "pipe", type: "6" }]), "ZIP_SPECIAL_FILE");
await rejects("tür: bitişik (contiguous) dosya", buildTar([{ name: "a", type: "7", data: "x" }]), "ZIP_UNSUPPORTED");
await rejects("tür: GNU seyrek dosya", buildTar([{ name: "a", type: "S", data: "x" }]), "ZIP_UNSUPPORTED");
await rejects("tür: PAX seyrek anahtar", buildTar([{ name: "x", type: "x", data: paxRecord("GNU.sparse.map", "0,1") }, { name: "a", data: "x" }]), "ZIP_UNSUPPORTED");
await rejects("tür: GNU uzun bağ (K)", buildTar([{ name: "K", type: "K", data: Buffer.from("x\0") }, { name: "a", data: "x" }]), "ZIP_UNSUPPORTED");
await rejects("tür: küresel PAX başlığında path", buildTar([{ name: "g", type: "g", data: paxRecord("path", "x") }, { name: "a", data: "x" }]), "ZIP_UNSUPPORTED");
await rejects("tür: base-256 boyut", buildTar([{ name: "a", data: "x", sizeField: Buffer.from([0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]) }]), "ZIP_UNSUPPORTED");
await rejects("tür: dizin boyut taşıyor", buildTar([{ name: "d", type: "5", size: 5 }]), "ZIP_INVALID");

// --- Çakışma ------------------------------------------------------------------------------------------------------
await rejects("çakışma: aynı yol iki kez", simpleTar([["a.txt", "1"], ["a.txt", "2"]]), "ZIP_DUPLICATE_ENTRY");
await rejects("çakışma: büyük/küçük harf", simpleTar([["Readme.md", "1"], ["README.MD", "2"]]), "ZIP_DUPLICATE_ENTRY");
await rejects("çakışma: Unicode normalleştirme", simpleTar([["caf\u00e9.txt", "1"], ["cafe\u0301.txt", "2"]]), "ZIP_DUPLICATE_ENTRY");
await rejects("çakışma: dosya altına girdi", simpleTar([["a", "1"], ["a/b", "2"]]), "ZIP_DUPLICATE_ENTRY");
await rejects("çakışma: dizinle aynı adlı dosya", buildTar([{ name: "a/", type: "5" }, { name: "a", data: "x" }]), "ZIP_DUPLICATE_ENTRY");

// --- Sınırlar ------------------------------------------------------------------------------------------------------
await rejects("sınır: girdi sayısı", simpleTar(Array.from({ length: 11 }, (_, index) => [`f${index}.txt`, "x"])), "ZIP_TOO_MANY_FILES", SMALL);
await rejects("sınır: arşiv boyutu", simpleTar([["a.txt", "x"]]), "ZIP_TOO_LARGE", { ...SMALL, maxArchiveBytes: 1024 });
await rejects("sınır: tek dosya", simpleTar([["a.bin", Buffer.alloc(2048)]]), "ZIP_EXPANDED_TOO_LARGE", { ...SMALL, maxFileBytes: 1024 });
await rejects("sınır: toplam açılmış boyut", simpleTar([["a", Buffer.alloc(700 * 1024)], ["b", Buffer.alloc(700 * 1024)]]), "ZIP_EXPANDED_TOO_LARGE", SMALL);
await rejects("sınır: PAX ile bildirilen dev boyut", buildTar([{ name: "x", type: "x", data: paxRecord("size", String(2 ** 40)) }, { name: "a", data: "x" }]), "ZIP_EXPANDED_TOO_LARGE", SMALL);
{
  // gzip bombası: 8 MiB sıfır ~ 8 KiB sıkıştırılmış (oran > 100); açılmış toplam sınırın altında olsa da oran reddi.
  const bomb = gz(simpleTar([["sifir.bin", Buffer.alloc(8 * 1024 * 1024)]]));
  assert.ok(bomb.length < 64 * 1024, `bomba küçük olmalı: ${bomb.length}`);
  await rejects("gzip bombası: sıkıştırma oranı", bomb, "ZIP_RATIO_TOO_HIGH", { ...DEFAULT_ZIP_LIMITS, maxFileBytes: 16 * 1024 * 1024 });
  // Açılmış akış tavanını aşan bomba akışta kesilir (disk/bellek dolmaz).
  const huge = gz(Buffer.alloc(40 * 1024 * 1024));
  await rejects("gzip bombası: açılmış tavan akışta kesilir", huge, "ZIP_EXPANDED_TOO_LARGE", { ...SMALL, maxArchiveBytes: 10 * 1024 * 1024 });
}

// --- Bozuk / hileli yapı ---------------------------------------------------------------------------------------------
await rejects("bozuk: boş girdi", Buffer.alloc(0), "ZIP_INVALID");
await rejects("bozuk: metin dosyası", Buffer.from("merhaba ".repeat(200)), "ZIP_INVALID");
await rejects("bozuk: yalnız sıfır blokları", Buffer.alloc(2048), "ZIP_EMPTY");
await rejects("bozuk: yalnız dizin", buildTar([{ name: "d/", type: "5" }]), "ZIP_EMPTY");
await rejects("bozuk: başlık sağlama toplamı", buildTar([{ name: "a.txt", data: "x", checksum: 1 }]), "ZIP_INVALID");
await rejects("bozuk: kesik veri", simpleTar([["a.txt", Buffer.alloc(4096)]]).subarray(0, 1024 + 100), "ZIP_INVALID");
await rejects("bozuk: veri yok ama boyut var", buildTar([{ name: "a.txt", data: "x", size: 100000, noData: true }]), "ZIP_INVALID");
await rejects("bozuk: sonlandırıcıdan sonra artık veri", buildTar([{ name: "a.txt", data: "x" }], { trailing: Buffer.from("fazladan") }), "ZIP_INVALID");
await rejects("bozuk: tek başına PAX başlığı", buildTar([{ name: "x", type: "x", data: paxRecord("path", "a") }]), "ZIP_INVALID");
await rejects("bozuk: iki ardışık PAX başlığı", buildTar([{ name: "x", type: "x", data: paxRecord("path", "a") }, { name: "x", type: "x", data: paxRecord("path", "b") }, { name: "c", data: "x" }]), "ZIP_INVALID");
await rejects("bozuk: PAX kaydı uzunluğu uyuşmuyor", buildTar([{ name: "x", type: "x", data: Buffer.from("99 path=a\n") }, { name: "a", data: "x" }]), "ZIP_INVALID");
await rejects("bozuk: gzip bozuk", gz(simpleTar([["a.txt", "x"]])).subarray(0, 30), "ZIP_CORRUPT");
await rejects("bozuk: gzip ortası bozuk", (() => { const data = Buffer.from(gz(simpleTar([["a.txt", "x".repeat(5000)]]))); data[20] ^= 0xff; return data; })(), "ZIP_CORRUPT");
{
  const octalGarbage = tarEntry({ name: "a.txt", data: "x" });
  octalGarbage.write("89", 124, "latin1");
  await rejects("bozuk: sekizlik olmayan boyut", Buffer.concat([octalGarbage, Buffer.alloc(1024)]), "ZIP_INVALID");
}

// --- İnceleme bulguları -----------------------------------------------------------------------------------------------
await rejects("meta: global PAX başlık seli", buildTar([...Array.from({ length: 31 }, () => ({ name: "g", type: "g", data: "" })), { name: "a", data: "x" }]), "ZIP_TOO_MANY_FILES", SMALL);
await rejects("PAX: onaltılık boyut", buildTar([{ name: "x", type: "x", data: paxRecord("size", "0x10") }, { name: "a", data: "x" }]), "ZIP_INVALID");
await rejects("PAX: üstel boyut", buildTar([{ name: "x", type: "x", data: paxRecord("size", "1e1") }, { name: "a", data: "x" }]), "ZIP_INVALID");
{
  // Oran bombası tavana varmadan kesilir: akış, tavandan çok önce durmalı (hata kodu ZIP_RATIO_TOO_HIGH, EXPANDED değil).
  const bomb = gz(simpleTar([["sifir.bin", Buffer.alloc(40 * 1024 * 1024)]]));
  await rejects("gzip bombası: oran erken kesilir", bomb, "ZIP_RATIO_TOO_HIGH", { ...DEFAULT_ZIP_LIMITS, maxFileBytes: 64 * 1024 * 1024 });
}

// --- Temizlik ------------------------------------------------------------------------------------------------------
const leftovers = [];
for (const dir of await readdir(base)) for (const name of await readdir(path.join(base, dir))) if (name.endsWith(".tar")) leftovers.push(`${dir}/${name}`);
assert.deepEqual(leftovers, [], "geçici açılmış-tar dosyası kalmamalı");
await rm(base, { recursive: true, force: true });
for (const line of results) console.log(`✓ ${line}`);
console.log(`✓ tar-archive: ${results.length} senaryo`);
