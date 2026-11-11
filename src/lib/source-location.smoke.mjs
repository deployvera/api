import assert from "node:assert/strict";
import {
  DEFAULT_BASE_DIRECTORY,
  DEFAULT_DOCKERFILE_LOCATION,
  SourceLocationError,
  normalizeBaseDirectory,
  normalizeDockerfileLocation,
  normalizeSourceLocation,
} from "./source-location.js";

// Base directory: a relative path inside the repository, normalised to "/a/b".
for (const [input, expected] of [
  [undefined, "/"], [null, "/"], ["", "/"], ["  ", "/"], ["/", "/"], ["//", "/"],
  ["apps/api", "/apps/api"], ["/apps/api", "/apps/api"], ["/apps/api/", "/apps/api"],
  ["services/web-1", "/services/web-1"], ["a.b/c_d/e@1+x", "/a.b/c_d/e@1+x"], ["  /apps/api  ", "/apps/api"],
]) assert.equal(normalizeBaseDirectory(input), expected, `base ${JSON.stringify(input)}`);

// Anything that could leave the repository, start an option or reach a shell is refused.
const hostile = [
  "..", "/..", "../x", "/../x", "a/../b", "a/./b", ".", "./a", "a//b", "/.git", "a/.git/b", ".hidden", "a/.env",
  "-flag", "a/-flag", "a b", "a;ls", "a&&b", "a|b", "a`id`", "$HOME", "$(id)", "a\\b", "a\nb", "a\rb", "a\tb", "a\0b",
  "~", "~/x", "a?b", "a*b", "a:b", "a'b", 'a"b', "a<b", "ü", "dizin/üst", "a".repeat(201), "/" + "a/".repeat(100),
];
for (const value of hostile) {
  assert.throws(() => normalizeBaseDirectory(value), { code: "BASE_DIRECTORY_INVALID" }, `base ${JSON.stringify(value)}`);
}
for (const value of [1, true, {}, [], ["a"]]) {
  assert.throws(() => normalizeBaseDirectory(value), { code: "BASE_DIRECTORY_INVALID" });
}

// Dockerfile location: a file path relative to the base directory.
for (const [input, expected] of [
  [undefined, "/Dockerfile"], [null, "/Dockerfile"], ["", "/Dockerfile"], ["Dockerfile", "/Dockerfile"],
  ["/Dockerfile.prod", "/Dockerfile.prod"], ["docker/api.Dockerfile", "/docker/api.Dockerfile"], ["/docker/Dockerfile", "/docker/Dockerfile"],
]) assert.equal(normalizeDockerfileLocation(input), expected, `dockerfile ${JSON.stringify(input)}`);
for (const value of ["/", "docker/", "/docker/", "..", "../Dockerfile", "a/../Dockerfile", "/.git/Dockerfile", "-Dockerfile", "a b", "a;b", "a\nb", "ü", "a".repeat(201), 7, {}]) {
  assert.throws(() => normalizeDockerfileLocation(value), { code: "DOCKERFILE_LOCATION_INVALID" }, `dockerfile ${JSON.stringify(value)}`);
}
assert.equal(DEFAULT_BASE_DIRECTORY, "/");
assert.equal(DEFAULT_DOCKERFILE_LOCATION, "/Dockerfile");

// Combined: only provided fields appear; Dockerfile paths need the Dockerfile build method.
assert.deepEqual(normalizeSourceLocation({}, "nixpacks"), {});
assert.deepEqual(normalizeSourceLocation({ baseDirectory: null, dockerfileLocation: null }, "dockerfile"), {});
assert.deepEqual(normalizeSourceLocation({ baseDirectory: "apps/api" }, "nixpacks"), { baseDirectory: "/apps/api" });
assert.deepEqual(normalizeSourceLocation({ baseDirectory: "apps/api", dockerfileLocation: "docker/Dockerfile" }, "dockerfile"),
  { baseDirectory: "/apps/api", dockerfileLocation: "/docker/Dockerfile" });
assert.deepEqual(normalizeSourceLocation({ dockerfileLocation: "" }, "nixpacks"), {}, "default Dockerfile path is harmless for other methods");
assert.throws(() => normalizeSourceLocation({ dockerfileLocation: "docker/Dockerfile" }, "nixpacks"), { code: "DOCKERFILE_LOCATION_UNSUPPORTED" });
assert.throws(() => normalizeSourceLocation({ dockerfileLocation: "docker/Dockerfile" }, "static"), { code: "DOCKERFILE_LOCATION_UNSUPPORTED" });
assert.throws(() => normalizeSourceLocation({ baseDirectory: "../x" }, "dockerfile"), SourceLocationError);

console.log("✓ source location: repository-relative paths only, hostile paths refused, defaults and build-method rules enforced");
