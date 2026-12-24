// Güvenli ZIP okuyucu. Harici unzip çalıştırılmaz; arşiv bellekteki bir Buffer olarak okunur.
// Önce TÜM merkezi dizin doğrulanır (yol, tür, boyut, çakışma), sonra dosyalar tek tek açılır.
// Dosya içeriği hiçbir hata iletisine veya günlüğe girmez; hata kodları sabittir.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

const inflateRaw = promisify(zlib.inflateRaw);

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const EOCD_SIZE = 22;
const CENTRAL_SIZE = 46;
const LOCAL_SIZE = 30;
const MIB = 1024 * 1024;

export const DEFAULT_ZIP_LIMITS = Object.freeze({
  maxArchiveBytes: 50 * MIB,
  maxExpandedBytes: 250 * MIB,
  maxFileBytes: 50 * MIB,
  maxEntries: 5000,
  maxPathBytes: 1024,
  maxSegmentBytes: 255,
  maxDepth: 24,
  // Sıkıştırma oranı sınırı (açılmış / sıkıştırılmış). Küçük girdiler oran kontrolüne girmez.
  maxRatio: 100,
  ratioFloorBytes: 64 * 1024,
});

export class ZipError extends Error {
  constructor(code, status = 422) {
    super(code);
    this.name = "ZipError";
    this.code = code;
    this.status = status;
  }
}

const fail = (code, status) => { throw new ZipError(code, status); };

// Kontrol karakterleri (C0/C1), satır/paragraf ayırıcılar, çift yönlü metin kontrolleri ve BOM.
const FORBIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028-\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;
const DRIVE_LETTER = /^[A-Za-z]:/;
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Merkezi dizindeki ham ad baytlarından güvenli, göreli bir yol çıkarır; aksi hâlde ZipError fırlatır. */
export function validateEntryName(rawName, limits = DEFAULT_ZIP_LIMITS) {
  if (!rawName.length || rawName.length > limits.maxPathBytes) fail("ZIP_UNSAFE_PATH");
  let name;
  try { name = utf8.decode(rawName); } catch { return fail("ZIP_UNSAFE_PATH"); }
  if (FORBIDDEN_CHARS.test(name) || name.includes("\\") || name.startsWith("/") || DRIVE_LETTER.test(name)) fail("ZIP_UNSAFE_PATH");
  const isDirectory = name.endsWith("/");
  const segments = (isDirectory ? name.slice(0, -1) : name).split("/");
  if (segments.length > limits.maxDepth) fail("ZIP_UNSAFE_PATH");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") fail("ZIP_UNSAFE_PATH");
    if (Buffer.byteLength(segment) > limits.maxSegmentBytes) fail("ZIP_UNSAFE_PATH");
    if (segment.toLowerCase() === ".git") fail("ZIP_FORBIDDEN_ENTRY");
  }
  return { segments, isDirectory };
}

/**
 * Çakışma denetimi (ZIP ve tar ortak): Unicode (NFC) + büyük/küçük harf duyarsız anahtar. Dosya ile dizin aynı yola düşemez;
 * aynı yol iki kez gelemez (bir dosyanın altına girdi eklenemez).
 */
export function createPathRegistry() {
  const seen = new Map(); // normalleştirilmiş yol -> "file" | "dir" | "implicit"
  const fold = (parts) => parts.map((segment) => segment.normalize("NFC").toLowerCase()).join("/");
  return (segments, isDirectory) => {
    for (let depth = 1; depth < segments.length; depth += 1) {
      const parent = fold(segments.slice(0, depth));
      if (seen.get(parent) === "file") fail("ZIP_DUPLICATE_ENTRY");
      if (!seen.has(parent)) seen.set(parent, "implicit");
    }
    const key = fold(segments);
    const previous = seen.get(key);
    if (isDirectory) {
      if (previous === "file" || previous === "dir") fail("ZIP_DUPLICATE_ENTRY");
      seen.set(key, "dir");
    } else {
      if (previous) fail("ZIP_DUPLICATE_ENTRY");
      seen.set(key, "file");
    }
  };
}

/** Hedef yolu `root` altında tutar (`path.resolve` sonrası kök önekini doğrular); dışına çıkan yol reddedilir. */
export function insideRoot(root, segments) {
  const target = path.resolve(root, ...segments);
  if (target !== root && !target.startsWith(root + path.sep)) fail("ZIP_UNSAFE_PATH");
  return target;
}

function findEndOfCentralDirectory(buffer) {
  const lowest = Math.max(0, buffer.length - EOCD_SIZE - 0xffff);
  for (let index = buffer.length - EOCD_SIZE; index >= lowest; index -= 1) {
    // Açıklama uzunluğu dosyanın sonuna tam oturmalı: arşivden sonra artık veri kabul edilmez.
    if (buffer.readUInt32LE(index) === SIG_EOCD && index + EOCD_SIZE + buffer.readUInt16LE(index + 20) === buffer.length) return index;
  }
  return -1;
}

/** Ek alanlarda zip64 (0x0001) ve AES şifreleme (0x9901) işaretlerini arar. */
function scanExtraField(extra) {
  let offset = 0;
  while (offset < extra.length) {
    if (offset + 4 > extra.length) fail("ZIP_INVALID");
    const id = extra.readUInt16LE(offset);
    const size = extra.readUInt16LE(offset + 2);
    if (offset + 4 + size > extra.length) fail("ZIP_INVALID");
    if (id === 0x0001) fail("ZIP_UNSUPPORTED");
    if (id === 0x9901) fail("ZIP_ENCRYPTED");
    offset += 4 + size;
  }
}

function assertRegularMode(versionMadeBy, externalAttributes) {
  const hostOs = versionMadeBy >> 8;
  const mode = externalAttributes >>> 16;
  const type = mode & 0o170000;
  if (type === 0o120000) fail("ZIP_SYMLINK");
  // Windows "yeniden ayrıştırma noktası" (bağlantı) özniteliği.
  if ((hostOs === 0 || hostOs === 10) && (externalAttributes & 0x400)) fail("ZIP_SYMLINK");
  if ((hostOs === 3 || hostOs === 19) && type !== 0 && type !== 0o100000 && type !== 0o040000) fail("ZIP_SPECIAL_FILE");
  return { executable: type === 0o100000 && (mode & 0o100) !== 0 };
}

/**
 * Merkezi dizini ve her yerel başlığı doğrular; HİÇBİR veri açmaz. Çıktı: sıralı, güvenli girdi listesi.
 * Reddedilenler: şifreli, zip64, çok parçalı, sembolik bağlantı/özel dosya, `..`/mutlak/ters eğik çizgi/sürücü
 * harfi/NUL yol, `.git`, çift ve (büyük-küçük harf/Unicode normalleştirmesiyle) çakışan yollar,
 * örtüşen girdiler, sınır aşımları ve yüksek sıkıştırma oranı.
 */
export function parseZip(buffer, limits = DEFAULT_ZIP_LIMITS) {
  if (!Buffer.isBuffer(buffer) || buffer.length < EOCD_SIZE) fail("ZIP_INVALID");
  if (buffer.length > limits.maxArchiveBytes) fail("ZIP_TOO_LARGE", 413);
  const eocd = findEndOfCentralDirectory(buffer);
  if (eocd < 0) fail("ZIP_INVALID");
  if (eocd >= 20 && buffer.readUInt32LE(eocd - 20) === SIG_ZIP64_LOCATOR) fail("ZIP_UNSUPPORTED");
  const diskNumber = buffer.readUInt16LE(eocd + 4);
  const centralDisk = buffer.readUInt16LE(eocd + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocd + 8);
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) fail("ZIP_UNSUPPORTED");
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) fail("ZIP_UNSUPPORTED");
  if (totalEntries === 0) fail("ZIP_EMPTY");
  if (totalEntries > limits.maxEntries) fail("ZIP_TOO_MANY_FILES");
  // Merkezi dizin EOCD'den hemen önce biter: aradaki/önceki fazladan veri (yapıştırılmış arşiv) kabul edilmez.
  if (centralOffset + centralSize !== eocd || centralSize < totalEntries * CENTRAL_SIZE) fail("ZIP_INVALID");

  const entries = [];
  const registerPath = createPathRegistry();
  let cursor = centralOffset;
  let expandedTotal = 0;
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + CENTRAL_SIZE > eocd || buffer.readUInt32LE(cursor) !== SIG_CENTRAL) fail("ZIP_INVALID");
    const versionMadeBy = buffer.readUInt16LE(cursor + 4);
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const size = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const diskStart = buffer.readUInt16LE(cursor + 34);
    const externalAttributes = buffer.readUInt32LE(cursor + 38);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const next = cursor + CENTRAL_SIZE + nameLength + extraLength + commentLength;
    if (next > eocd) fail("ZIP_INVALID");
    const rawName = buffer.subarray(cursor + CENTRAL_SIZE, cursor + CENTRAL_SIZE + nameLength);
    const extra = buffer.subarray(cursor + CENTRAL_SIZE + nameLength, cursor + CENTRAL_SIZE + nameLength + extraLength);
    cursor = next;

    if (flags & (0x0001 | 0x0040 | 0x2000)) fail("ZIP_ENCRYPTED");
    if (method === 99) fail("ZIP_ENCRYPTED");
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) fail("ZIP_UNSUPPORTED");
    scanExtraField(extra);
    if (method !== 0 && method !== 8) fail("ZIP_UNSUPPORTED");
    if (diskStart !== 0) fail("ZIP_UNSUPPORTED");

    const { segments, isDirectory } = validateEntryName(rawName, limits);
    const { executable } = assertRegularMode(versionMadeBy, externalAttributes);
    if (isDirectory && (size !== 0 || compressedSize > 2)) fail("ZIP_INVALID");
    if (!isDirectory) {
      if (size > limits.maxFileBytes) fail("ZIP_EXPANDED_TOO_LARGE");
      if (method === 0 && size !== compressedSize) fail("ZIP_INVALID");
      if (size > limits.ratioFloorBytes && size / Math.max(compressedSize, 1) > limits.maxRatio) fail("ZIP_RATIO_TOO_HIGH");
      expandedTotal += size;
      if (expandedTotal > limits.maxExpandedBytes) fail("ZIP_EXPANDED_TOO_LARGE");
    }

    registerPath(segments, isDirectory);

    // Yerel başlık: ad ve yöntem merkezi dizinle aynı olmalı; veri merkezi dizinden önce kalmalı.
    if (localOffset + LOCAL_SIZE > centralOffset || buffer.readUInt32LE(localOffset) !== SIG_LOCAL) fail("ZIP_INVALID");
    if (buffer.readUInt16LE(localOffset + 6) & (0x0001 | 0x0040 | 0x2000)) fail("ZIP_ENCRYPTED");
    if (buffer.readUInt16LE(localOffset + 8) !== method) fail("ZIP_INVALID");
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + LOCAL_SIZE + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > centralOffset) fail("ZIP_INVALID");
    if (!rawName.equals(buffer.subarray(localOffset + LOCAL_SIZE, localOffset + LOCAL_SIZE + localNameLength))) fail("ZIP_INVALID");

    entries.push({ segments, isDirectory, method, crc, size, compressedSize, dataStart, localOffset, dataEnd, executable });
  }
  if (cursor !== eocd) fail("ZIP_INVALID");

  // Örtüşen girdiler ("zip quine/overlap" bombası) reddedilir.
  const byOffset = [...entries].sort((a, b) => a.localOffset - b.localOffset);
  for (let index = 1; index < byOffset.length; index += 1) {
    if (byOffset[index].localOffset < byOffset[index - 1].dataEnd) fail("ZIP_INVALID");
  }
  return entries;
}

/** `__MACOSX/` ve `.DS_Store` çöpünü atar; tüm girdiler tek bir üst klasörde ise o klasörü soyar. */
export function normalizeEntries(entries) {
  const kept = entries.filter((entry) => entry.segments[0] !== "__MACOSX" && entry.segments.at(-1) !== ".DS_Store");
  const files = kept.filter((entry) => !entry.isDirectory);
  if (!files.length) fail("ZIP_EMPTY");
  const first = kept[0].segments[0];
  const wrapped = kept.every((entry) => entry.segments[0] === first && (entry.segments.length > 1 || entry.isDirectory));
  if (!wrapped) return kept;
  return kept
    .map((entry) => ({ ...entry, segments: entry.segments.slice(1) }))
    .filter((entry) => entry.segments.length > 0);
}

async function readEntry(buffer, entry, budget) {
  const data = buffer.subarray(entry.dataStart, entry.dataEnd);
  let output;
  if (entry.method === 0) {
    output = data;
  } else {
    try {
      // maxOutputLength: akışta kes. Bildirilen boyuttan fazla çıktı üreten veri (zip bombası) açılmadan durur.
      output = await inflateRaw(data, { maxOutputLength: Math.max(1, Math.min(entry.size, budget.remaining)) });
    } catch (error) {
      fail(error?.code === "ERR_BUFFER_TOO_LARGE" ? "ZIP_EXPANDED_TOO_LARGE" : "ZIP_CORRUPT");
    }
  }
  if (output.length !== entry.size || zlib.crc32(output) !== entry.crc) fail("ZIP_CORRUPT");
  budget.remaining -= output.length;
  return output;
}

/**
 * Arşivi `destination` altına açar. Yalnız düzenli dosya ve dizin yazılır; her hedef yol `path.resolve` ile
 * kök altında doğrulanır; dosyalar `wx` ile açıldığı için var olan bir şeyin üzerine yazılamaz.
 * İç içe arşivler (zip içindeki zip) AÇILMAZ; sıradan dosya olarak kalır.
 */
export async function extractZip(buffer, destination, limits = DEFAULT_ZIP_LIMITS) {
  const entries = normalizeEntries(parseZip(buffer, limits));
  const root = path.resolve(destination);
  const budget = { remaining: limits.maxExpandedBytes };
  let files = 0;
  let expandedBytes = 0;
  const resolveInside = (segments) => insideRoot(root, segments);
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    const target = resolveInside(entry.segments);
    if (entry.isDirectory) {
      await mkdir(target, { recursive: true, mode: 0o755 });
      continue;
    }
    const content = await readEntry(buffer, entry, budget);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
    // setuid/setgid/sticky asla taşınmaz: yalnız 0644 veya 0755.
    await writeFile(target, content, { flag: "wx", mode: entry.executable ? 0o755 : 0o644 });
    files += 1;
    expandedBytes += content.length;
  }
  return { files, expandedBytes };
}
