// Güvenli tar / tar.gz okuyucu. Harici tar çalıştırılmaz. Önce TÜM başlıklar doğrulanır (yol, tür, boyut, çakışma),
// sonra dosyalar tek tek açılır. Hata kodları ZIP ile ortaktır (zip-archive.js ZipError); içerik hiçbir iletiye girmez.
// gzip akıtılarak geçici dosyaya açılır ve açılmış boyut sınırında kesilir (bellekte büyük tampon tutulmaz).
import { createWriteStream } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import { createPathRegistry, DEFAULT_ZIP_LIMITS, insideRoot, normalizeEntries, validateEntryName, ZipError } from "./zip-archive.js";

const BLOCK = 512;
const MAX_META_BYTES = 64 * 1024;
const COPY_CHUNK = 1024 * 1024;

const fail = (code, status) => { throw new ZipError(code, status); };
const roundUp = (size) => Math.ceil(size / BLOCK) * BLOCK;

export const isGzip = (buffer) => buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
export const isTar = (buffer) => buffer.length >= 262 && buffer.toString("latin1", 257, 262) === "ustar";

const cString = (buffer, start, length) => {
  const field = buffer.subarray(start, start + length);
  const end = field.indexOf(0);
  return end < 0 ? field : field.subarray(0, end);
};

/** Sekizlik sayı alanı (NUL/boşlukla biter). Base-256 (büyük dosya) ve geçersiz karakterler reddedilir. */
function octal(header, start, length) {
  if (header[start] & 0x80) fail("ZIP_UNSUPPORTED");
  const text = cString(header, start, length).toString("latin1").replace(/^ +| +$/g, "");
  if (!/^[0-7]*$/.test(text)) fail("ZIP_INVALID");
  return text ? parseInt(text, 8) : 0;
}

function checksumValid(header) {
  const stored = octal(header, 148, 8);
  let sum = 0;
  for (let index = 0; index < BLOCK; index += 1) sum += index >= 148 && index < 156 ? 0x20 : header[index];
  return sum === stored;
}

/** PAX kayıtları: "<uzunluk> <anahtar>=<değer>\n". Yalnız path ve size kullanılır; seyrek (sparse) dosyalar reddedilir. */
function parsePax(data) {
  const out = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    const lengthText = space < 0 ? "" : data.toString("latin1", offset, space);
    const length = /^\d{1,6}$/.test(lengthText) ? Number(lengthText) : NaN;
    if (!Number.isInteger(length) || length < 5 || offset + length > data.length || data[offset + length - 1] !== 0x0a) fail("ZIP_INVALID");
    const record = data.subarray(space + 1, offset + length - 1);
    const equals = record.indexOf(0x3d);
    if (equals < 1) fail("ZIP_INVALID");
    const key = record.toString("utf8", 0, equals);
    if (key.startsWith("GNU.sparse")) fail("ZIP_UNSUPPORTED");
    if (key === "path") out.path = record.subarray(equals + 1);
    if (key === "size") {
      const sizeText = record.toString("latin1", equals + 1);
      const size = /^\d{1,15}$/.test(sizeText) ? Number(sizeText) : NaN;
      if (!Number.isSafeInteger(size)) fail("ZIP_INVALID");
      out.size = size;
    }
    offset += length;
  }
  return out;
}

const KIND = Object.freeze({ file: "file", dir: "dir" });
function entryKind(type) {
  switch (type) {
    case "0": case "\0": return KIND.file;
    case "5": return KIND.dir;
    case "1": case "2": fail("ZIP_SYMLINK"); break;
    case "3": case "4": case "6": fail("ZIP_SPECIAL_FILE"); break;
    default: fail("ZIP_UNSUPPORTED");
  }
  return null;
}

async function readAt(handle, position, length) {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await handle.read(buffer, read, length - read, position + read);
    if (!bytesRead) fail("ZIP_INVALID");
    read += bytesRead;
  }
  return buffer;
}

async function onlyZeros(handle, from, size) {
  for (let position = from; position < size; position += COPY_CHUNK) {
    const chunk = await readAt(handle, position, Math.min(COPY_CHUNK, size - position));
    if (chunk.some((byte) => byte !== 0)) return false;
  }
  return true;
}

/** Başlıkları sırayla doğrular; veri açmaz. Çıktı: güvenli girdi listesi ({segments,isDirectory,size,dataStart,executable}). */
async function parseTar(handle, fileSize, limits) {
  const entries = [];
  const registerPath = createPathRegistry();
  let position = 0;
  let expandedTotal = 0;
  let pendingPax = null;
  let pendingLongName = null;
  let metaHeaders = 0;
  for (;;) {
    if (position === fileSize && entries.length) break;
    if (position + BLOCK > fileSize) fail("ZIP_INVALID");
    const header = await readAt(handle, position, BLOCK);
    if (header.every((byte) => byte === 0)) {
      // Sonlandırıcı blok(lar)dan sonra yalnız sıfır gelebilir; arşivden sonra artık veri kabul edilmez.
      if (!(await onlyZeros(handle, position, fileSize))) fail("ZIP_INVALID");
      break;
    }
    if (!checksumValid(header)) fail("ZIP_INVALID");
    const type = String.fromCharCode(header[156]);
    let size = octal(header, 124, 12);
    const dataStart = position + BLOCK;

    if (type === "x" || type === "g" || type === "L") {
      // Meta başlıkları girdi sayılmaz; sınırsız "g" seli CPU/G-Ç harcatmasın diye ayrı tavan.
      if ((metaHeaders += 1) > limits.maxEntries * 3) fail("ZIP_TOO_MANY_FILES");
      if (size > MAX_META_BYTES || dataStart + size > fileSize) fail("ZIP_INVALID");
      const data = await readAt(handle, dataStart, size);
      if (type === "x") {
        if (pendingPax) fail("ZIP_INVALID");
        pendingPax = parsePax(data);
      } else if (type === "L") {
        if (pendingLongName) fail("ZIP_INVALID");
        pendingLongName = cString(data, 0, data.length);
      } else {
        const global = parsePax(data);
        if (global.path || global.size !== undefined) fail("ZIP_UNSUPPORTED");
      }
      position = dataStart + roundUp(size);
      continue;
    }

    const kind = entryKind(type);
    if (entries.length + 1 > limits.maxEntries) fail("ZIP_TOO_MANY_FILES");
    const ustar = header.toString("latin1", 257, 263) === "ustar\0";
    const prefix = ustar ? cString(header, 345, 155) : Buffer.alloc(0);
    const base = cString(header, 0, 100);
    let rawName = pendingPax?.path ?? pendingLongName ?? (prefix.length ? Buffer.concat([prefix, Buffer.from("/"), base]) : base);
    if (pendingPax?.size !== undefined) size = pendingPax.size;
    pendingPax = null;
    pendingLongName = null;
    const mode = octal(header, 100, 8);

    if (kind === KIND.dir && size !== 0) fail("ZIP_INVALID");
    if (kind === KIND.file) {
      if (rawName.length && rawName[rawName.length - 1] === 0x2f) fail("ZIP_INVALID");
      if (size > limits.maxFileBytes) fail("ZIP_EXPANDED_TOO_LARGE");
      expandedTotal += size;
      if (expandedTotal > limits.maxExpandedBytes) fail("ZIP_EXPANDED_TOO_LARGE");
      if (dataStart + size > fileSize) fail("ZIP_INVALID");
    }
    // `tar -czf x.tgz ./*` biçimindeki "./" önekleri soyulur; kök dizin girdisi ("./") atlanır.
    while (rawName.length >= 2 && rawName[0] === 0x2e && rawName[1] === 0x2f) rawName = rawName.subarray(2);
    position = dataStart + (kind === KIND.file ? roundUp(size) : 0);
    if (!rawName.length || (rawName.length === 1 && rawName[0] === 0x2e)) {
      if (kind === KIND.file) fail("ZIP_UNSAFE_PATH");
      continue;
    }
    if (kind === KIND.dir && rawName[rawName.length - 1] !== 0x2f) rawName = Buffer.concat([rawName, Buffer.from("/")]);
    const { segments, isDirectory } = validateEntryName(rawName, limits);
    registerPath(segments, isDirectory);
    entries.push({ segments, isDirectory, size, dataStart, executable: kind === KIND.file && (mode & 0o100) !== 0 });
  }
  if (pendingPax || pendingLongName) fail("ZIP_INVALID");
  if (!entries.length) fail("ZIP_EMPTY");
  return entries;
}

/** Arşivi (tar ya da gzip'li tar) akıtarak geçici dosyaya yazar; açılmış boyut sınırını aşan akış kesilir. */
async function materialize(archive, tempFile, limits) {
  if (!isGzip(archive)) {
    await pipeline(Readable.from([archive]), createWriteStream(tempFile, { flags: "wx", mode: 0o600 }));
    return;
  }
  // tar başlık/dolgu payı: girdi başına en çok birkaç blok + sonlandırıcı bloklar.
  const ceiling = limits.maxExpandedBytes + limits.maxEntries * 5 * BLOCK + 64 * 1024;
  let seen = 0;
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      seen += chunk.length;
      // Oran erken denetlenir: bomba tavana (yüzlerce MB) varmadan, eşik aşılır aşılmaz kesilir.
      if (seen > limits.ratioFloorBytes && seen / archive.length > limits.maxRatio) return callback(new ZipError("ZIP_RATIO_TOO_HIGH"));
      return callback(seen > ceiling ? new ZipError("ZIP_EXPANDED_TOO_LARGE") : null, chunk);
    },
  });
  try {
    await pipeline(Readable.from([archive]), zlib.createGunzip(), counter, createWriteStream(tempFile, { flags: "wx", mode: 0o600 }));
  } catch (error) {
    if (error instanceof ZipError) throw error;
    // Yalnız zlib çözme hataları "bozuk arşiv"dir; disk dolu gibi işletim hataları olduğu gibi (500) yükselir.
    throw typeof error?.code === "string" && /^(Z_|ERR_)/.test(error.code) ? new ZipError("ZIP_CORRUPT") : error;
  }
}

/**
 * Arşivi `destination` altına açar. Yalnız düzenli dosya ve dizin yazılır (bağlantı, aygıt, fifo, seyrek dosya reddedilir);
 * her hedef yol kök altında doğrulanır; dosyalar `wx` ile açılır; setuid/setgid taşınmaz (0644/0755).
 * Dönüş: { files, expandedBytes }. `tempFile`, çağıranın temizleyeceği geçici açılmış-tar dosyasıdır.
 */
export async function extractTar(archive, destination, limits = DEFAULT_ZIP_LIMITS, tempFile = `${destination}.tar`) {
  if (!Buffer.isBuffer(archive) || archive.length < (isGzip(archive) ? 20 : BLOCK)) fail("ZIP_INVALID");
  if (archive.length > limits.maxArchiveBytes) fail("ZIP_TOO_LARGE", 413);
  const root = path.resolve(destination);
  await mkdir(path.dirname(root), { recursive: true, mode: 0o700 });
  let handle = null;
  try {
    await materialize(archive, tempFile, limits);
    handle = await open(tempFile, "r");
    const fileSize = (await handle.stat()).size;
    const entries = normalizeEntries(await parseTar(handle, fileSize, limits));
    await mkdir(root, { recursive: true, mode: 0o700 });
    let files = 0;
    let expandedBytes = 0;
    for (const entry of entries) {
      const target = insideRoot(root, entry.segments);
      if (entry.isDirectory) {
        await mkdir(target, { recursive: true, mode: 0o755 });
        continue;
      }
      await mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
      const out = await open(target, "wx", entry.executable ? 0o755 : 0o644);
      try {
        for (let copied = 0; copied < entry.size;) {
          const chunk = await readAt(handle, entry.dataStart + copied, Math.min(COPY_CHUNK, entry.size - copied));
          await out.write(chunk);
          copied += chunk.length;
        }
      } finally {
        await out.close();
      }
      files += 1;
      expandedBytes += entry.size;
    }
    return { files, expandedBytes };
  } finally {
    await handle?.close();
    await rm(tempFile, { force: true });
  }
}
