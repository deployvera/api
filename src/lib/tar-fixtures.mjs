// Yalnız testler için: bilerek bozuk/kötü niyetli tar baytları üreten küçük yazıcı. Üretim koduna girmez.
const BLOCK = 512;

const octalField = (value, length) => Buffer.from(`${value.toString(8).padStart(length - 1, "0")}\0`, "latin1");

/**
 * entry: { name, data, type="0", mode=0o644, linkname, prefix, magic="ustar\0", version="00", size (üstüne yaz),
 *          checksum (üstüne yaz), sizeField (ham 12 bayt), noData }
 * Dönüş: başlık + (varsa) veri + dolgu.
 */
export function tarEntry(entry) {
  const header = Buffer.alloc(BLOCK);
  const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? "", "utf8");
  const type = entry.type ?? "0";
  const name = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(entry.name, "utf8");
  name.copy(header, 0, 0, Math.min(100, name.length));
  octalField(entry.mode ?? (type === "5" ? 0o755 : 0o644), 8).copy(header, 100);
  octalField(0, 8).copy(header, 108);
  octalField(0, 8).copy(header, 116);
  (entry.sizeField ?? octalField(entry.size ?? (["0", "x", "g", "L", "7", "S"].includes(type) ? data.length : 0), 12)).copy(header, 124);
  octalField(0, 12).copy(header, 136);
  header.fill(0x20, 148, 156);
  header.write(type, 156, "latin1");
  if (entry.linkname) Buffer.from(entry.linkname).copy(header, 157, 0, 100);
  Buffer.from(entry.magic ?? "ustar\0", "latin1").copy(header, 257);
  Buffer.from(entry.version ?? "00", "latin1").copy(header, 263);
  if (entry.prefix) Buffer.from(entry.prefix).copy(header, 345, 0, 155);
  let sum = 0;
  for (const byte of header) sum += byte;
  const checksum = entry.checksum ?? sum;
  Buffer.from(`${checksum.toString(8).padStart(6, "0")}\0 `, "latin1").copy(header, 148);
  const padding = Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK);
  return Buffer.concat([header, entry.noData ? Buffer.alloc(0) : data, entry.noData ? Buffer.alloc(0) : padding]);
}

/** PAX kaydı: "<uzunluk> anahtar=değer\n" (uzunluk kendini de sayar). */
export function paxRecord(key, value) {
  const body = Buffer.concat([Buffer.from(` ${key}=`), Buffer.isBuffer(value) ? value : Buffer.from(String(value)), Buffer.from("\n")]);
  let length = body.length + 1;
  while (String(length).length + body.length !== length) length = String(length).length + body.length;
  return Buffer.concat([Buffer.from(String(length)), body]);
}

/** options: { terminator=2 (sıfır blok sayısı), trailing (arşivden sonra eklenen bayt) } */
export function buildTar(entries, options = {}) {
  const parts = entries.map((entry) => (Buffer.isBuffer(entry) ? entry : tarEntry(entry)));
  parts.push(Buffer.alloc(BLOCK * (options.terminator ?? 2)));
  if (options.trailing) parts.push(options.trailing);
  return Buffer.concat(parts);
}

export function simpleTar(files) {
  return buildTar(files.map(([name, data]) => ({ name, data })));
}
