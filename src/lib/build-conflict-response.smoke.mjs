import assert from "node:assert/strict";
import fs from "node:fs";


assert.match(
  source,
  /\["BUILD_IN_PROGRESS", "BUILD_NOT_RUNNING"/,
  "an active account build must be returned as an HTTP conflict",
);

console.log("build conflict response smoke test passed");
