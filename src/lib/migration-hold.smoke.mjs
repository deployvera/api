import assert from "node:assert/strict";
import { dropHeldFailures, holdKey, makeHoldLookup } from "./migration-hold.js";

const list = [
  { deployment_uuid: "a", status: "failed" },
  { deployment_uuid: "b", status: "finished" },
  { deployment_uuid: "c", status: "failed" },
];
const held = new Set(["a", "b"]);

assert.deepEqual(dropHeldFailures(list, held).map((d) => d.deployment_uuid), ["b", "c"], "yalnız tutulan başarısız düşer; tutulan başarılı ve tutulmayan başarısız kalır");
assert.deepEqual(dropHeldFailures({ deployments: list, count: 3 }, held).deployments.map((d) => d.deployment_uuid), ["b", "c"]);
assert.equal(dropHeldFailures(list, new Set()), list, "boş kümede liste aynen döner");
assert.equal(dropHeldFailures(null, held), null);
assert.equal(holdKey("x"), "deploy:railpack-hold:x");

const lookup = makeHoldLookup({ sMembers: async (key) => (key === holdKey("app") ? ["a"] : []) });
assert.deepEqual([...(await lookup("app"))], ["a"]);
const broken = makeHoldLookup({ sMembers: async () => { throw new Error("redis kapalı"); } });
assert.equal((await broken("app")).size, 0, "Redis hatasında boş küme");
console.log("migration-hold smoke ✓");
