import assert from "node:assert/strict";


const read = await readDatabaseBackups("u1", "d1", {
});

await assert.rejects(readDatabaseBackups("u2", "d1", { findOwn, listBackups: async () => [], listExecutions: async () => [] }), { code: "DATABASE_NOT_FOUND" });
await assert.rejects(readDatabaseBackups("u1", "d9", { findOwn, listBackups: async () => [], listExecutions: async () => [] }), { code: "DATABASE_NOT_FOUND" });


let ticket;
await requestDatabaseRestore("u1", "d1", { backupId: "e1e1e1e1e1", note: "yanlış silme" }, { findOwn, createTicket: async (_u, t) => { ticket = t; return { id: "t1" }; } });
assert.equal(ticket.department, "TECHNICAL"); assert.match(ticket.message, /e1e1e1e1e1/);
await assert.rejects(requestDatabaseRestore("u1", "d1", { backupId: "../x" }, { findOwn, createTicket: async () => ({}) }), { code: "BACKUP_ID_INVALID" });
assert.equal(publicExecution({ uuid: "x", size: "abc" }).sizeBytes, null);
