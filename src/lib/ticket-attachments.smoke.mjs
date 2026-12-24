import assert from "node:assert/strict";
import net from "node:net";
import {
  safeAttachmentName,
  scanTicketAttachment,
  validateTicketAttachment,
  TicketAttachmentError,
} from "./ticket-attachments.js";

const png = Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]), Buffer.from("safe")]);
assert.equal(validateTicketAttachment({ filename: "screen.png", buffer: png }).mimeType, "image/png");
assert.equal(safeAttachmentName("../screen.png"), "screen.png");
assert.equal(safeAttachmentName("ekran-görüntüsü.png"), "ekran-görüntüsü.png");
assert.throws(() => validateTicketAttachment({ filename: "screen.jpg", buffer: png }), (error) => error.code === "ATTACHMENT_CONTENT_INVALID");
assert.throws(() => validateTicketAttachment({ filename: "payload.svg", buffer: Buffer.from("<svg/>") }), (error) => error.code === "ATTACHMENT_TYPE_INVALID");
assert.throws(() => validateTicketAttachment({ filename: "payload.txt", buffer: Buffer.from([0,1,2]) }), (error) => error.code === "ATTACHMENT_CONTENT_INVALID");

const server = net.createServer((socket) => {
  socket.on("data", () => {});
  socket.on("end", () => socket.end("stream: OK\0"));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert.equal(typeof address, "object");
assert.deepEqual(await scanTicketAttachment(png, { host: "127.0.0.1", port: address.port, timeoutMs: 2_000 }), { engine: "clamav", result: "CLEAN" });
await new Promise((resolve) => server.close(resolve));

const infectedServer = net.createServer((socket) => {
  socket.on("data", () => {});
  socket.on("end", () => socket.end("stream: Eicar-Signature FOUND\0"));
});
await new Promise((resolve) => infectedServer.listen(0, "127.0.0.1", resolve));
const infectedAddress = infectedServer.address();
assert.equal(typeof infectedAddress, "object");
await assert.rejects(
  scanTicketAttachment(png, { host: "127.0.0.1", port: infectedAddress.port, timeoutMs: 2_000 }),
  (error) => error instanceof TicketAttachmentError && error.code === "ATTACHMENT_INFECTED",
);
await new Promise((resolve) => infectedServer.close(resolve));

await assert.rejects(
  scanTicketAttachment(png, { host: "127.0.0.1", port: 1, timeoutMs: 100 }),
  (error) => error instanceof TicketAttachmentError && error.code === "ATTACHMENT_SCANNER_UNAVAILABLE",
);

// TICKET_AV_HOST tanımsızken yükleme kapalı kalır (fail-closed): tarama reddedilir,
// hiçbir ağ bağlantısı denenmez.
delete process.env.TICKET_AV_HOST;
await assert.rejects(
  scanTicketAttachment(png),
  (error) => error instanceof TicketAttachmentError && error.code === "ATTACHMENT_SCANNER_UNAVAILABLE" && error.status === 503,
);
process.env.TICKET_AV_HOST = "";
await assert.rejects(
  scanTicketAttachment(png),
  (error) => error.code === "ATTACHMENT_SCANNER_UNAVAILABLE",
);

console.log("✓ ticket attachments: magic bytes, unsafe types and fail-closed ClamAV");
