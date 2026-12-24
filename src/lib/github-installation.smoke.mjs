import assert from "node:assert/strict";
import { installationAuthorizationUrl } from "./github-installation.js";

const url = new URL(installationAuthorizationUrl("deploy vera", "state/value"));
assert.equal(url.origin, "https://github.com");
assert.equal(url.pathname, "/apps/deploy%20vera/installations/new");
assert.equal(url.searchParams.get("state"), "state/value");
assert.throws(() => installationAuthorizationUrl("deployvera", ""), TypeError);

console.log("✓ GitHub installation authorization URL smoke test passed");
