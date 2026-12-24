/**
 * setApplicationResourceLimits `custom_docker_run_options` alanını ezmemeli:
 * platform bayrakları (--init, --cgroup-parent, no-new-privileges) yenilenir,
 * `--security-opt seccomp=...` gibi diğer seçenekler korunur. Ağ yok; fetch sahte.
 */
import assert from "node:assert/strict";

process.env.COOLIFY_URL = "http://coolify.test";
process.env.COOLIFY_TOKEN = "t";
process.env.COOLIFY_SERVER_UUID = "s";
process.env.SERVICE_RESOURCE_POOLS_ENABLED = "true";
process.env.COOLIFY_CGROUP_PARENT_SUPPORTED = "true";
process.env.COOLIFY_SECURITY_OPT_SUPPORTED = "true";

let stored = "";
const patches = [];
globalThis.fetch = async (url, init) => {
  if (init.method === "PATCH") {
    patches.push(JSON.parse(init.body));
    return new Response("{}", { status: 200 });
  }
  return new Response(JSON.stringify({ uuid: "app", custom_docker_run_options: stored }), { status: 200 });
};

const { mergeDockerRunOptions, setApplicationResourceLimits } = await import("./coolify.js");
const seccomp = "--security-opt seccomp=/etc/docker/seccomp/playwright.json";
const parent = "deployvera-dv0123456789abcdef0123456789abcdef.slice";
const oldParent = "deployvera-dvffffffffffffffffffffffffffffffff.slice";

// Saf birleştirme
assert.equal(mergeDockerRunOptions(`--init --cgroup-parent=${oldParent} ${seccomp}`, `--init --cgroup-parent=${parent}`),
  `--init --cgroup-parent=${parent} ${seccomp}`);
assert.equal(mergeDockerRunOptions("", "--init"), "--init");
assert.equal(mergeDockerRunOptions(null, "--init --cgroup-parent=x.slice"), "--init --cgroup-parent=x.slice");
// Eski no-new-privileges (iki yazım) tekrarlanmaz; seccomp ve diğerleri kalır.
assert.equal(
  mergeDockerRunOptions(`--init --security-opt=no-new-privileges:true --security-opt no-new-privileges ${seccomp} --cap-add SYS_ADMIN --hostname "a b"`, "--init --security-opt=no-new-privileges:true"),
  `--init --security-opt=no-new-privileges:true ${seccomp} --cap-add SYS_ADMIN --hostname "a b"`,
);
// `--security-opt=seccomp=...` (eşittirli) biçimi de korunur.
assert.equal(mergeDockerRunOptions("--security-opt=seccomp=/p.json", "--init"), "--init --security-opt=seccomp=/p.json");
// Kaynak havuzu kapanınca --cgroup-parent düşer, seccomp kalır.
assert.equal(mergeDockerRunOptions(`--init --cgroup-parent=${parent} ${seccomp}`, "--init"), `--init ${seccomp}`);

// Uçtan uca: senkron seccomp'u düşürmez, parent'ı yeniler, limitleri yazar.
stored = `--init --cgroup-parent=${oldParent} ${seccomp}`;
await setApplicationResourceLimits("app", { cpus: 2, memoryMb: 2048, diskGb: 10, resourcePool: true, cgroupParent: parent });
assert.equal(patches.length, 1);
assert.equal(patches[0].limits_memory, "2048M");
assert.equal(
  patches[0].custom_docker_run_options,
  `--init --security-opt=no-new-privileges:true --cgroup-parent=${parent} ${seccomp}`,
);
// İkinci senkron aynı sonucu verir (idempotent).
stored = patches[0].custom_docker_run_options;
await setApplicationResourceLimits("app", { cpus: 2, memoryMb: 2048, diskGb: 10, resourcePool: true, cgroupParent: parent });
assert.equal(patches[1].custom_docker_run_options, patches[0].custom_docker_run_options);

console.log("✓ coolify docker options merge smoke");
