// Yalnız testler için: bilerek bozuk/kötü niyetli ZIP baytları üreten küçük yazıcı. Üretim koduna girmez.
import zlib from "node:zlib";

const u16 = (value) => { const buffer = Buffer.alloc(2); buffer.writeUInt16LE(value); return buffer; };
const u32 = (value) => { const buffer = Buffer.alloc(4); buffer.writeUInt32LE(value >>> 0); return buffer; };

/**
 * entries[]: { name, data, method=8, mode (unix st_mode), host=3, flags=0, extra, crc, compressedSize, size,
 *              rawData (hazır sıkıştırılmış bayt), localName, localOffsetFrom (başka girdinin yerel başlığına işaret et), disk=0, dosAttributes }
 * options: { comment, eocd: { disk, centralDisk, entriesOnDisk, total, size, offset }, zip64Locator, trailing }
 */
export function buildZip(entries, options = {}) {
  const chunks = [];
  let position = 0;
  const push = (buffer) => { chunks.push(buffer); position += buffer.length; };
  const central = [];
  const offsets = [];
  for (const entry of entries) {
    const nameBytes = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(entry.name, "utf8");
    const localNameBytes = entry.localName === undefined ? nameBytes : Buffer.from(entry.localName, "utf8");
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? "", "utf8");
    const method = entry.method ?? 8;
    const payload = entry.rawData ?? (method === 8 ? zlib.deflateRawSync(data) : data);
    const crc = entry.crc ?? zlib.crc32(data);
    const flags = entry.flags ?? 0;
    const extra = entry.extra ?? Buffer.alloc(0);
    const compressedSize = entry.compressedSize ?? payload.length;
    const size = entry.size ?? data.length;
    let offset = position;
    if (entry.localOffsetFrom !== undefined) {
      offset = offsets[entry.localOffsetFrom];
    } else if (entry.localOffset !== undefined) {
      offset = entry.localOffset; // yerel kayıt başka bir girdinin ek alanına gömülü (yazılmaz)
    } else {
      push(Buffer.concat([u32(0x04034b50), u16(20), u16(flags), u16(method), u16(0), u16(0x21), u32(crc),
        u32(compressedSize), u32(size), u16(localNameBytes.length), u16(extra.length), localNameBytes, extra]));
      push(payload);
    }
    offsets.push(offset);
    const host = entry.host ?? 3;
    const external = entry.dosAttributes !== undefined ? entry.dosAttributes : ((entry.mode ?? (nameBytes.at(-1) === 0x2f ? 0o040755 : 0o100644)) << 16) >>> 0;
    central.push(Buffer.concat([u32(0x02014b50), u16((host << 8) | 20), u16(20), u16(flags), u16(method), u16(0), u16(0x21), u32(crc),
      u32(compressedSize), u32(size), u16(nameBytes.length), u16(extra.length), u16(0), u16(entry.disk ?? 0), u16(0), u32(external), u32(offset),
      nameBytes, extra]));
  }
  const centralOffset = position;
  const centralBlock = Buffer.concat(central);
  push(centralBlock);
  if (options.zip64Locator) push(Buffer.concat([u32(0x07064b50), u32(0), Buffer.alloc(8), u32(1)]));
  const eocd = options.eocd ?? {};
  const comment = Buffer.from(options.comment ?? "", "utf8");
  push(Buffer.concat([u32(0x06054b50), u16(eocd.disk ?? 0), u16(eocd.centralDisk ?? 0), u16(eocd.entriesOnDisk ?? entries.length),
    u16(eocd.total ?? entries.length), u32(eocd.size ?? centralBlock.length), u32(eocd.offset ?? centralOffset), u16(comment.length), comment]));
  if (options.trailing) push(options.trailing);
  return Buffer.concat(chunks);
}

/** Tek bir yerel başlık + veri kaydı (başka bir girdinin ek alanına gömmek için). */
export function localRecord(name, data) {
  const nameBytes = Buffer.from(name, "utf8");
  const raw = Buffer.from(data, "utf8");
  return Buffer.concat([u32(0x04034b50), u16(20), u16(0), u16(0), u16(0), u16(0x21), u32(zlib.crc32(raw)), u32(raw.length), u32(raw.length),
    u16(nameBytes.length), u16(0), nameBytes, raw]);
}

/** Kısa yol: [["a/b.txt", "içerik"], ...] */
export const simpleZip = (files, options) => buildZip(files.map(([name, data]) => ({ name, data })), options);
