import assert from "node:assert/strict";
import { validateCompose, memoryToMb, isSafeRelativePath, COMPOSE_LIMITS } from "./compose-validator.js";

const svc = (body, extra = "") => `services:\n  web:\n${body.split("\n").map((l) => `    ${l}`).join("\n")}\n${extra}`;
const codes = (r) => r.errors.map((e) => e.code);
const ok = (name, yaml, options) => { const r = validateCompose(yaml, options); assert.equal(r.ok, true, `${name}: beklenen kabul, hata: ${JSON.stringify(r.errors)}`); return r; };
const bad = (name, yaml, code, options) => {
  const r = validateCompose(yaml, options);
  assert.equal(r.ok, false, `${name}: beklenen ret`);
  assert.ok(codes(r).includes(code), `${name}: ${code} bekleniyordu, gelen: ${codes(r)}`);
  return r;
};

// ---- meşru dosyalar
const good = ok("tipik", `name: shop
services:
  web:
    build: .
    expose: ["3000"]
    environment:
      NODE_ENV: production
      DATABASE_URL: postgres://app:\${DB_PASSWORD}@db:5432/app
    depends_on: [db]
    mem_limit: 512m
    cpus: 0.5
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://localhost:3000"]
  db:
    image: postgres:16
    volumes:
      - dbdata:/var/lib/postgresql/data
    deploy:
      resources:
        limits: { memory: 1g, cpus: "1" }
volumes:
  dbdata:
networks:
  default:
`);
assert.deepEqual(good.summary.publicPorts, [{ service: "web", port: 3000 }]);
assert.equal(good.summary.services.length, 2);
ok("long-syntax named volume", svc("image: redis:7\nvolumes:\n  - type: volume\n    source: data\n    target: /data", "volumes:\n  data: {}\n"));
ok("anonim volume", svc("image: redis:7\nvolumes:\n  - /data"));
ok("tmpfs", svc("image: redis:7\ntmpfs: [/tmp]"));
ok("build alt klasör", svc("build:\n  context: ./api\n  dockerfile: docker/Dockerfile\n  args:\n    A: b"));
ok("security_opt no-new-privileges", svc("image: x\nsecurity_opt: [no-new-privileges:true]"));
ok("anchor + merge", `x-common: &common\n  restart: unless-stopped\n  image: nginx\nservices:\n  a:\n    <<: *common\n  b:\n    <<: *common\n`);
ok("compose'ta boş sürüm alanı", `version: "3.9"\nservices:\n  a:\n    image: nginx\n`);

// ---- tehlikeli seçenekler (her biri tek başına reddedilmeli)
const dangerous = [
  ["privileged", "privileged: true", "privileged"],
  ["privileged string", "privileged: 'yes'", "privileged"],
  ["cap_add", "cap_add: [SYS_ADMIN]", "cap_add"],
  ["devices", "devices: ['/dev/sda:/dev/sda']", "devices"],
  ["network_mode host", "network_mode: host", "host_network"],
  ["network_mode service", "network_mode: 'service:db'", "host_network"],
  ["pid host", "pid: host", "host_namespace"],
  ["ipc host", "ipc: host", "host_namespace"],
  ["uts host", "uts: host", "host_namespace"],
  ["userns host", "userns_mode: host", "host_namespace"],
  ["cgroup host", "cgroup: host", "host_namespace"],
  ["cgroup_parent", "cgroup_parent: /system.slice", "cgroup_parent"],
  ["ports", "ports: ['80:80']", "ports_published"],
  ["ports yalnız container", "ports: ['3000']", "ports_published"],
  ["ports long", "ports:\n  - target: 80\n    published: 8080", "ports_published"],
  ["extra_hosts", "extra_hosts: ['a:1.1.1.1']", "extra_hosts"],
  ["sysctls", "sysctls: { net.ipv4.ip_forward: 1 }", "sysctls"],
  ["security_opt seccomp", "security_opt: ['seccomp:unconfined']", "unconfined_security"],
  ["security_opt apparmor", "security_opt: ['apparmor=unconfined']", "unconfined_security"],
  ["security_opt label", "security_opt: ['label:disable']", "unconfined_security"],
  ["security_opt başka", "security_opt: ['systempaths=unconfined']", "unconfined_security"],
  ["extends", "extends: { file: other.yml, service: a }", "unsupported_feature"],
  ["configs", "configs: [c]", "unsupported_feature"],
  ["secrets", "secrets: [s]", "unsupported_feature"],
  ["container_name", "container_name: coolify", "container_name"],
  ["links", "links: [db]", "links"],
  ["volumes_from", "volumes_from: [db]", "volumes_from"],
  ["runtime", "runtime: nvidia", "runtime"],
  ["group_add", "group_add: ['0']", "group_add"],
  ["dns", "dns: ['1.1.1.1']", "dns"],
  ["logging", "logging: { driver: syslog }", "logging"],
  ["use_api_socket", "use_api_socket: true", "docker_socket"],
  ["bilinmeyen anahtar", "frobnicate: 1", "unsupported_option"],
  ["traefik etiketi (liste)", "labels:\n  - traefik.http.routers.x.rule=Host(`victim.example`)", "routing_labels"],
  ["traefik etiketi (harita)", "labels:\n  traefik.enable: 'true'", "routing_labels"],
  ["caddy etiketi", "labels:\n  caddy: victim.example", "routing_labels"],
  ["coolify etiketi", "labels:\n  coolify.managed: 'true'", "routing_labels"],
];
for (const [name, line, code] of dangerous) {
  bad(name, svc(`image: nginx\n${line}`), code);
  // build tabanlı servis de aynı şekilde reddedilmeli
  bad(`${name} (build)`, svc(`build: .\n${line}`), code);
}

// ---- volume kaçışları
const volumeEscapes = [
  ["docker.sock kısa", "/var/run/docker.sock:/var/run/docker.sock", "docker_socket"],
  ["docker.sock ro", "/var/run/docker.sock:/var/run/docker.sock:ro", "docker_socket"],
  ["host kökü", "/:/host", "host_mount"],
  ["host /etc", "/etc:/etc:ro", "host_mount"],
  ["/proc", "/proc:/hostproc", "host_mount"],
  ["göreli bind", "./data:/data", "host_mount"],
  ["göreli bind ..", "../secrets:/s", "host_mount"],
  ["nokta bind", ".:/app", "host_mount"],
  ["home", "~/.ssh:/root/.ssh", "host_mount"],
  ["değişkenli kaynak", "${HOST_DIR}:/data", "host_mount"],
  ["değişkenli kaynak 2", "$HOME:/data", "host_mount"],
  ["Windows sürücüsü", "C:\\\\data:/data", "host_mount"],
  ["bildirilmemiş named", "ghost:/data", "undeclared_volume"],
];
for (const [name, line, code] of volumeEscapes) bad(name, svc(`image: nginx\nvolumes:\n  - ${JSON.stringify(line)}`), code);
bad("long bind", svc("image: x\nvolumes:\n  - type: bind\n    source: /etc\n    target: /e"), "host_mount");
bad("long bind relative", svc("image: x\nvolumes:\n  - type: bind\n    source: ./x\n    target: /e"), "host_mount");
bad("long bind sock", svc("image: x\nvolumes:\n  - type: bind\n    source: /run/docker.sock\n    target: /s"), "docker_socket");
bad("long volume yol kaynağı", svc("image: x\nvolumes:\n  - type: volume\n    source: /etc\n    target: /e"), "host_mount");
bad("hedefte sock", svc("image: x\nvolumes:\n  - data:/var/run/docker.sock", "volumes:\n  data: {}\n"), "docker_socket");
bad("named volume driver_opts bind", svc("image: x\nvolumes: [v:/d]", "volumes:\n  v:\n    driver: local\n    driver_opts:\n      type: none\n      o: bind\n      device: /etc\n"), "host_mount");
bad("named volume driver_opts yalnız", svc("image: x\nvolumes: [v:/d]", "volumes:\n  v:\n    driver_opts: { device: /etc }\n"), "host_mount");
bad("harici volume", svc("image: x\nvolumes: [v:/d]", "volumes:\n  v:\n    external: true\n"), "external_resource");
bad("harici ağ", svc("image: x\nnetworks: [n]", "networks:\n  n:\n    external: true\n"), "external_resource");
bad("bildirilmemiş ağ", svc("image: x\nnetworks: [coolify]"), "undeclared_network");
bad("ağ driver host", svc("image: x", "networks:\n  default:\n    driver: host\n"), "network_option");
bad("ağ driver_opts", svc("image: x", "networks:\n  default:\n    driver_opts: { foo: bar }\n"), "network_option");
bad("ağ ipam", svc("image: x", "networks:\n  default:\n    ipam: { config: [{ subnet: 10.0.0.0/8 }] }\n"), "network_option");

// ---- build bağlamı kaçışları
for (const [name, context] of [["üst klasör", "../"], ["ikili üst", "a/../../b"], ["mutlak", "/"], ["mutlak etc", "/etc"], ["home", "~"], ["URL", "https://github.com/x/y.git"], ["git URL", "git@github.com:x/y.git"], ["değişken", "${CTX}"], ["backslash", "..\\\\x"], ["file şeması", "file:///etc"], ["kaçış sonradan", "./a/b/../../.."]]) {
  bad(`build context ${name}`, svc(`build:\n  context: ${JSON.stringify(context)}`), "build_context_escape");
  bad(`build kısa ${name}`, svc(`build: ${JSON.stringify(context)}`), "build_context_escape");
}
bad("dockerfile kaçışı", svc("build:\n  context: .\n  dockerfile: ../../etc/passwd"), "build_context_escape");
bad("dockerfile mutlak", svc("build:\n  context: .\n  dockerfile: /etc/shadow"), "build_context_escape");
bad("env_file kaçışı", svc("image: x\nenv_file: ../../.env"), "build_context_escape");
bad("env_file mutlak", svc("image: x\nenv_file: [/etc/environment]"), "build_context_escape");
for (const key of ["network: host", "ssh: [default]", "secrets: [x]", "additional_contexts: { a: /etc }", "privileged: true", "extra_hosts: ['a:1.1.1.1']", "cache_from: [x]", "dockerfile_inline: 'FROM scratch'", "entitlements: [security.insecure]"]) {
  bad(`build ${key}`, svc(`build:\n  context: .\n  ${key}`), key.startsWith("privileged") ? "privileged" : key.startsWith("extra_hosts") ? "extra_hosts" : "build_option");
}
ok("build context nokta yolu", svc("build:\n  context: ./a/./b\n  dockerfile: Dockerfile.prod"));

// ---- üst düzey
bad("üst düzey configs", `${svc("image: x")}configs:\n  c:\n    file: /etc/passwd\n`, "unsupported_feature");
bad("üst düzey secrets", `${svc("image: x")}secrets:\n  s:\n    file: /etc/passwd\n`, "unsupported_feature");
bad("include", `include:\n  - ../other/compose.yml\n${svc("image: x")}`, "unsupported_feature");
bad("üst düzey bilinmeyen", `${svc("image: x")}foo: bar\n`, "unsupported_option");
bad("servis yok", "services: {}\n", "no_services");
bad("services yok", "name: x\n", "no_services");
bad("kök liste", "- a\n- b\n", "not_a_mapping");
bad("kök skaler", "hello\n", "not_a_mapping");
bad("kaynak yok", svc("restart: always"), "no_source");
bad("geçersiz servis adı", "services:\n  '../x':\n    image: a\n", "invalid_name");
bad("servis gövdesi liste", "services:\n  a: [x]\n", "invalid_service");
bad("boş", "", "empty");
bad("yalnız boşluk", "   \n", "empty");

// ---- YAML saldırıları
bad("bozuk yaml", "services:\n  a: [\n", "invalid_yaml");
bad("çift doküman", `${svc("image: x")}---\n${svc("image: y")}`, "invalid_yaml");
bad("yinelenen anahtar", "services:\n  a:\n    image: x\n  a:\n    image: y\n", "invalid_yaml");
bad("yinelenen servis anahtarı", "services:\n  a:\n    image: x\n    image: y\n", "invalid_yaml");
bad("js etiketi", "services:\n  a:\n    image: !!js/function 'x'\n", "invalid_yaml");
bad("binary etiketi", "services:\n  a:\n    image: !!binary aGk=\n", "invalid_yaml");
bad("proto anahtarı", "services:\n  a:\n    image: x\n    environment:\n      __proto__: x\n", "forbidden_key");
bad("proto servis", "services:\n  __proto__:\n    image: x\n", "forbidden_key");
bad("NUL", "services:\n  a:\n    image: x\u0000\n", "invalid_yaml");
bad("büyük dosya", `services:\n  a:\n    image: x\n    command: "${"a".repeat(COMPOSE_LIMITS.maxBytes)}"\n`, "too_large");
{
  // milyar kahkaha: katmanlı alias genişlemesi
  const lines = ["a: &a [x, x, x, x, x, x, x, x, x]"];
  for (const [prev, next] of [["a", "b"], ["b", "c"], ["c", "d"], ["d", "e"], ["e", "f"], ["f", "g"], ["g", "h"], ["h", "i"]]) lines.push(`${next}: &${next} [${Array(9).fill(`*${prev}`).join(", ")}]`);
  const r = validateCompose(`x-lol:\n${lines.map((l) => `  ${l}`).join("\n")}\n${svc("image: x")}`);
  assert.equal(r.ok, false, "alias bombası reddedilmeli");
  assert.ok(codes(r).some((c) => ["too_many_aliases", "too_large_tree", "invalid_yaml"].includes(c)), codes(r).join());
}
{
  const aliases = Array.from({ length: 60 }, () => "*base").join(", ");
  bad("çok alias", `x-b: &base {a: 1}\nx-list: [${aliases}]\n${svc("image: x")}`, "too_many_aliases");
}
bad("çok derin", `x-deep: ${"[".repeat(30)}${"]".repeat(30)}\n${svc("image: x")}`, "too_deep");

// ---- sınırlar
{
  const many = Array.from({ length: COMPOSE_LIMITS.maxServices + 1 }, (_, i) => `  s${i}:\n    image: x`).join("\n");
  bad("çok servis", `services:\n${many}\n`, "too_many_services");
  const exact = Array.from({ length: COMPOSE_LIMITS.maxServices }, (_, i) => `  s${i}:\n    image: x`).join("\n");
  ok("tam sınırda servis", `services:\n${exact}\n`);
}
bad("cpus tavanı", svc("image: x\ncpus: 64"), "resource_limit");
bad("cpus geçersiz", svc("image: x\ncpus: lots"), "resource_limit");
bad("mem_limit tavanı", svc("image: x\nmem_limit: 512g"), "resource_limit");
bad("mem_limit geçersiz", svc("image: x\nmem_limit: much"), "resource_limit");
bad("deploy memory tavanı", svc("image: x\ndeploy:\n  resources:\n    limits:\n      memory: 100g"), "resource_limit");
bad("deploy cpus tavanı", svc("image: x\ndeploy:\n  resources:\n    limits:\n      cpus: '99'"), "resource_limit");
bad("replicas", svc("image: x\ndeploy:\n  replicas: 5"), "resource_limit");
bad("deploy placement", svc("image: x\ndeploy:\n  placement: { constraints: [node.role==manager] }"), "unsupported_option");
bad("deploy mode", svc("image: x\ndeploy:\n  mode: global"), "unsupported_option");
bad("shm_size tavanı", svc("image: x\nshm_size: 64g"), "resource_limit");
bad("pids_limit tavanı", svc("image: x\npids_limit: 100000"), "resource_limit");
bad("toplam bellek", `services:\n${Array.from({ length: 5 }, (_, i) => `  s${i}:\n    image: x\n    mem_limit: 10g`).join("\n")}\n`, "resource_limit");
bad("plan tavanı verilmiş", svc("image: x\nmem_limit: 2g"), "resource_limit", { limits: { maxMemoryMbPerService: 1024 } });
ok("plan tavanı içinde", svc("image: x\nmem_limit: 1g"), { limits: { maxMemoryMbPerService: 1024 } });
bad("çok env", svc(`image: x\nenvironment:\n${Array.from({ length: 300 }, (_, i) => `  K${i}: v`).join("\n")}`), "too_many_entries");
bad("env adı geçersiz", svc("image: x\nenvironment:\n  'A B': c"), "invalid_value");
bad("env değeri nesne", svc("image: x\nenvironment:\n  A: { b: c }"), "invalid_value");
bad("çok volume", `${svc("image: x")}volumes:\n${Array.from({ length: 25 }, (_, i) => `  v${i}: {}`).join("\n")}\n`, "too_many_volumes");
bad("restart geçersiz", svc("image: x\nrestart: sometimes"), "invalid_value");
bad("expose geçersiz", svc("image: x\nexpose: ['abc']"), "invalid_value");
bad("expose aralık", svc("image: x\nexpose: ['0']"), "invalid_value");
bad("depends_on bilinmeyen", svc("image: x\ndepends_on: [ghost]"), "invalid_value");
bad("healthcheck bilinmeyen alan", svc("image: x\nhealthcheck: { test: ['CMD','true'], exec: x }"), "invalid_value");
bad("ulimits bilinmeyen", svc("image: x\nulimits: { memlock: -1 }"), "invalid_value");
bad("platform", svc("image: x\nplatform: windows/amd64"), "invalid_value");
bad("tmpfs mutlak değil", svc("image: x\ntmpfs: ['../x']"), "invalid_value");
bad("cap_drop değer", svc("image: x\ncap_drop: ['all; rm']"), "invalid_value");
bad("image boşluklu", svc("image: 'a b'"), "invalid_image");

// ---- tek tek yardımcılar
assert.equal(memoryToMb("512m"), 512);
assert.equal(memoryToMb("1g"), 1024);
assert.equal(memoryToMb("1.5GB"), 1536);
assert.equal(memoryToMb(1073741824), 1024);
assert.equal(memoryToMb("lots"), null);
assert.equal(memoryToMb("-1"), null);
for (const good of [".", "./", "api", "./api/web", "a/./b", "docker/Dockerfile"]) assert.equal(isSafeRelativePath(good), true, good);
for (const evil of ["..", "../", "/", "/etc", "~", "~/x", "a/../..", "http://x", "git@h:x", "$X", "a\\b", "a\0b", "", 5, null, "a\nb"]) assert.equal(isSafeRelativePath(evil), false, String(evil));

// ---- hata nesnesi biçimi
{
  const r = validateCompose(svc("image: x\nprivileged: true\nports: ['80:80']"));
  assert.equal(r.ok, false);
  assert.deepEqual(codes(r).sort(), ["ports_published", "privileged"]);
  assert.ok(r.errors.every((e) => e.severity === "blocker" && e.service === "web" && typeof e.path === "string"));
}
assert.equal(validateCompose(null).ok, false);
assert.equal(validateCompose(42).ok, false);
assert.equal(validateCompose(undefined).ok, false);

console.log("compose-validator smoke ok");
