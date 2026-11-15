import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";

export const TICKET_ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;
export const TICKET_ATTACHMENT_MAX_PER_MESSAGE = 3;
export const TICKET_ATTACHMENT_MAX_TICKET_BYTES = 20 * 1024 * 1024;

const ACCEPTED = new Map([
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".pdf", "application/pdf"],
  [".txt", "text/plain"],
  [".log", "text/plain"],
  [".csv", "text/csv"],
]);

export class TicketAttachmentError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function safeAttachmentName(value) {
  const normalized = String(value || "").normalize("NFC");
  const name = path.basename(normalized).replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!name || name === "." || name === ".." || Buffer.byteLength(name, "utf8") > 180) {
    throw new TicketAttachmentError("ATTACHMENT_NAME_INVALID", "Dosya adı geçersiz");
  }
  return name;
}

function isUtf8Text(buffer) {
  if (buffer.includes(0)) return false;
  return Buffer.from(buffer.toString("utf8"), "utf8").equals(buffer);
}

export function validateTicketAttachment({ filename, buffer }) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 1) {
    throw new TicketAttachmentError("ATTACHMENT_EMPTY", "Dosya boş");
  }
  if (buffer.length > TICKET_ATTACHMENT_MAX_BYTES) {
    throw new TicketAttachmentError("ATTACHMENT_TOO_LARGE", "Dosya 5 MB sınırını aşıyor", 413);
  }

  const safeName = safeAttachmentName(filename);
  const extension = path.extname(safeName).toLowerCase();
  const expected = ACCEPTED.get(extension);
  if (!expected) {
    throw new TicketAttachmentError("ATTACHMENT_TYPE_INVALID", "Bu dosya türüne izin verilmiyor", 415);
  }

  let detected = null;
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) detected = "image/jpeg";
  else if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) detected = "image/png";
  else if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") detected = "image/webp";
  else if (buffer.subarray(0, 5).toString("ascii") === "%PDF-") detected = "application/pdf";
  else if (isUtf8Text(buffer) && ["text/plain", "text/csv"].includes(expected)) detected = expected;

  if (detected !== expected) {
    throw new TicketAttachmentError("ATTACHMENT_CONTENT_INVALID", "Dosya içeriği uzantısıyla eşleşmiyor", 415);
  }

  return {
    filename: safeName,
    mimeType: detected,
    sizeBytes: buffer.length,
    sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
  };
}

export async function scanTicketAttachment(buffer, {
  host = process.env.TICKET_AV_HOST,
  port = Number(process.env.TICKET_AV_PORT || 3310),
  timeoutMs = Number(process.env.TICKET_AV_TIMEOUT_MS || 15_000),
} = {}) {
  if (!host) {
    throw new TicketAttachmentError("ATTACHMENT_SCANNER_UNAVAILABLE", "Virüs tarayıcısı yapılandırılmamış", 503);
  }

  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const chunks = [];
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error); else resolve(result);
    };

    socket.setTimeout(timeoutMs, () => finish(new TicketAttachmentError(
      "ATTACHMENT_SCANNER_UNAVAILABLE", "Virüs tarayıcısı zaman aşımına uğradı", 503,
    )));
    socket.on("error", () => finish(new TicketAttachmentError(
      "ATTACHMENT_SCANNER_UNAVAILABLE", "Virüs tarayıcısına ulaşılamıyor", 503,
    )));
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => {
      const response = Buffer.concat(chunks).toString("utf8").replace(/\0+$/g, "").trim();
      if (/\bOK$/i.test(response)) return finish(null, { engine: "clamav", result: "CLEAN" });
      if (/\bFOUND$/i.test(response)) {
        return finish(new TicketAttachmentError("ATTACHMENT_INFECTED", "Dosya zararlı içerik taşıyor", 422));
      }
      return finish(new TicketAttachmentError(
        "ATTACHMENT_SCANNER_UNAVAILABLE", "Virüs tarayıcısı doğrulanamayan yanıt verdi", 503,
      ));
    });
    socket.on("connect", () => {
      socket.write("zINSTREAM\0");
      for (let offset = 0; offset < buffer.length; offset += 64 * 1024) {
        const chunk = buffer.subarray(offset, Math.min(buffer.length, offset + 64 * 1024));
        const length = Buffer.allocUnsafe(4);
        length.writeUInt32BE(chunk.length);
        socket.write(length);
        socket.write(chunk);
      }
      socket.end(Buffer.alloc(4));
    });
  });
}
