import assert from "node:assert/strict";
import { databaseAdminBase } from "./db-admin-url.js";

const pub = { ADMINER_URL: "https://db.ea.acme.example/", ADMINER_INTERNAL_URL: "http://db.192.168.10.47.sslip.io/", MONGO_ADMIN_URL: "https://mongo.ea.acme.example" };
const req = (origin) => ({ headers: origin ? { origin } : {} });

assert.equal(databaseAdminBase(req("https://proje.ea.acme.example"), "", pub), "https://db.ea.acme.example");
assert.equal(databaseAdminBase(req("http://ws.acme.example"), "", pub), "http://db.192.168.10.47.sslip.io");
assert.equal(databaseAdminBase(req("http://ws.acme.example"), "MONGO_ADMIN_URL", pub), "http://db.192.168.10.47.sslip.io");
assert.equal(databaseAdminBase(req("https://x.test"), "MONGO_ADMIN_URL", pub), "https://mongo.ea.acme.example");
assert.equal(databaseAdminBase(req(), "", pub), "https://db.ea.acme.example");
assert.equal(databaseAdminBase(req("http://ws.acme.example"), "", { ADMINER_URL: "https://db.deployvera.com" }), "https://db.deployvera.com");
assert.equal(databaseAdminBase(req("http://a.test"), "", {}), "");
console.log("db-admin-url smoke ok");
