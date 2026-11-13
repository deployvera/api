import { parseDocument, visit, isAlias } from "yaml";

/**
 * Müşteri docker-compose.yml doğrulayıcısı. SAF: ağ, dosya, veritabanı yok.
 *
 * Güvenlik modeli İZİN LİSTESİdir: tanınmayan her servis/üst düzey anahtar
 * reddedilir. Bilinen tehlikeli anahtarlar ayrıca kendi kodlarıyla raporlanır
 * (kullanıcı "neden" sorusunu görsün diye). Bu çok kiracılı düğümde bir Compose
 * dosyası host'a (docker.sock, bind mount, host namespace, ayrıcalıklı mod)
 * dokunabilirse tek müşteri bütün düğümü ele geçirir; bu yüzden panelin tarayıcı
 * içi çözümlemesi (user-panel app/tools/compose-analysis.ts) yalnızca bilgi
 * amaçlıdır, bağlayıcı olan bu dosyadır. Kod adları panelle aynı tutulur.
 *
 * Her deploy öncesinde (ilk oluşturma, elle, webhook, yeniden başlatma)
 * Coolify'a gitmeden yeniden çalıştırılmalıdır; bkz. compose-guard.js.
 */

export const COMPOSE_LIMITS = Object.freeze({
  maxBytes: 100 * 1024,
  maxServices: 10,
  maxAliases: 50,
  maxAnchors: 50,
  maxDepth: 12,
  maxNodes: 20_000,
  maxListEntries: 200,
  maxNamedVolumes: 20,
  maxNameLength: 63,
  // Hizmet başına tavanlar; çağıran (plan kotası) daha düşüğünü verebilir.
  maxCpusPerService: 8,
  maxMemoryMbPerService: 16 * 1024,
  maxMemoryMbTotal: 32 * 1024,
  maxShmMb: 1024,
  maxReplicas: 1,
});

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

// Servis anahtarları: izin listesi. true = ek denetim yok (değer türü ayrıca sınanır).
const SERVICE_ALLOWED = new Set([
  "image", "build", "command", "entrypoint", "environment", "env_file", "expose", "depends_on",
  "healthcheck", "restart", "working_dir", "user", "labels", "volumes", "networks", "deploy",
  "cpus", "mem_limit", "mem_reservation", "memswap_limit", "pids_limit", "stop_grace_period",
  "stop_signal", "tty", "stdin_open", "init", "hostname", "read_only", "tmpfs", "shm_size",
  "ulimits", "platform", "pull_policy", "profiles", "cap_drop", "security_opt", "annotations",
]);
// Bilinen tehlikeli anahtar -> panelle ortak kod. Listede olmayan anahtar "unsupported_option".
const SERVICE_DANGEROUS = new Map([
  ["privileged", "privileged"], ["cap_add", "cap_add"], ["devices", "devices"], ["device_cgroup_rules", "devices"],
  ["network_mode", "host_network"], ["pid", "host_namespace"], ["ipc", "host_namespace"], ["uts", "host_namespace"],
  ["userns_mode", "host_namespace"], ["cgroup", "host_namespace"], ["cgroup_parent", "cgroup_parent"],
  ["ports", "ports_published"], ["extra_hosts", "extra_hosts"], ["sysctls", "sysctls"],
  ["extends", "unsupported_feature"], ["configs", "unsupported_feature"], ["secrets", "unsupported_feature"],
  ["container_name", "container_name"], ["links", "links"], ["external_links", "links"],
  ["volumes_from", "volumes_from"], ["runtime", "runtime"], ["gpus", "runtime"], ["group_add", "group_add"],
  ["mac_address", "mac_address"], ["dns", "dns"], ["dns_search", "dns"], ["dns_opt", "dns"],
  ["logging", "logging"], ["isolation", "runtime"], ["oom_score_adj", "runtime"], ["credential_spec", "runtime"],
  ["develop", "unsupported_feature"], ["post_start", "unsupported_feature"], ["pre_stop", "unsupported_feature"],
  ["provider", "unsupported_feature"], ["models", "unsupported_feature"], ["use_api_socket", "docker_socket"],
  ["blkio_config", "runtime"], ["cpu_shares", "runtime"], ["cpuset", "runtime"], ["cpu_quota", "runtime"], ["cpu_period", "runtime"],
]);
const TOP_ALLOWED = new Set(["name", "version", "services", "volumes", "networks"]);
const TOP_DANGEROUS = new Map([["configs", "unsupported_feature"], ["secrets", "unsupported_feature"], ["include", "unsupported_feature"], ["models", "unsupported_feature"]]);
const BUILD_ALLOWED = new Set(["context", "dockerfile", "args", "target", "labels"]);
const BUILD_DANGEROUS = new Map([
  ["network", "build_option"], ["ssh", "build_option"], ["secrets", "build_option"], ["additional_contexts", "build_option"],
  ["privileged", "privileged"], ["extra_hosts", "extra_hosts"], ["cache_from", "build_option"], ["cache_to", "build_option"],
  ["dockerfile_inline", "build_option"], ["entitlements", "build_option"], ["platforms", "build_option"], ["pull", "build_option"],
  ["no_cache", "build_option"], ["isolation", "build_option"], ["ulimits", "build_option"], ["tags", "build_option"],
]);
const DEPLOY_ALLOWED = new Set(["resources", "replicas", "restart_policy", "labels"]);
const SEPARATE_NETWORKS = new Set(["default"]);

const isDict = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const own = (o, k) => (Object.hasOwn(o, k) ? o[k] : undefined);
const isScalar = (v) => ["string", "number", "boolean"].includes(typeof v) || v === null;
const isTrue = (v) => v === true || (typeof v === "string" && /^(?:true|yes|on|1)$/i.test(v.trim()));

/** "512m", "1g", "1.5GB", 1073741824 -> MB (yukarı yuvarlanır); geçersizse null. */
export function memoryToMb(value) {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? Math.ceil(value / 1048576) : null;
  const match = /^(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib|t|tb|tib)?$/i.exec(String(value ?? "").trim());
  if (!match) return null;
  const unit = (match[2] || "b").toLowerCase()[0];
  const factor = { b: 1, k: 1024, m: 1048576, g: 1073741824, t: 1099511627776 }[unit];
  return Math.ceil((Number(match[1]) * factor) / 1048576);
}

function cpuNumber(value) {
  const n = typeof value === "number" ? value : /^\d+(?:\.\d+)?$/.test(String(value ?? "").trim()) ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Yol repo kökünün içinde mi? Mutlak, `..`, `~`, URL, değişken, Windows sürücüsü reddedilir. */
export function isSafeRelativePath(value) {
  if (typeof value !== "string") return false;
  const text = value.trim();
  if (!text || text.length > 300 || /[\0\r\n$:#?*|<>"'`;&]/.test(text)) return false;
  if (/^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/|\\|~)/.test(text) || text.includes("\\")) return false;
  const parts = text.split("/").filter((p) => p !== "" && p !== ".");
  return !parts.some((p) => p === "..");
}

/**
 * @param {string} text Compose YAML metni
 * @param {{ limits?: Partial<typeof COMPOSE_LIMITS> }} [options]
 * @returns {{ ok: boolean, errors: Issue[], warnings: Issue[], summary: object|null }}
 *   Issue: { severity, code, service?, path?, params? }
 */
export function validateCompose(text, options = {}) {
  const limits = { ...COMPOSE_LIMITS, ...(options.limits || {}) };
  const errors = [];
  const warnings = [];
  const fail = (code, service, path, params) => errors.push({ severity: "blocker", code, ...(service ? { service } : {}), ...(path ? { path } : {}), ...(params ? { params } : {}) });
  const warn = (code, service, params) => warnings.push({ severity: "warning", code, ...(service ? { service } : {}), ...(params ? { params } : {}) });
  const result = () => ({ ok: errors.length === 0, errors, warnings, summary });
  let summary = null;

  if (typeof text !== "string" || text.trim() === "") { fail("empty"); return result(); }
  if (Buffer.byteLength(text, "utf8") > limits.maxBytes) { fail("too_large", null, null, { maxBytes: limits.maxBytes }); return result(); }
  if (text.includes("\0")) { fail("invalid_yaml"); return result(); }

  let doc;
  try { doc = parseDocument(text, { maxAliasCount: limits.maxAliases, merge: true, uniqueKeys: true, strict: true, version: "1.2", prettyErrors: false }); }
  catch { fail("invalid_yaml"); return result(); }
  if (doc.errors.length > 0) {
    const tooManyAliases = doc.errors.some((e) => /alias/i.test(e.message || "") && /excessive|count|many/i.test(e.message || ""));
    fail(tooManyAliases ? "too_many_aliases" : "invalid_yaml", null, null, tooManyAliases ? { max: limits.maxAliases } : undefined);
    return result();
  }
  // Bilinmeyen/özel etiketler (!!js/function, !!binary vb.) kabul edilmez.
  if (doc.warnings.some((w) => /tag/i.test(w.message || ""))) { fail("invalid_yaml"); return result(); }

  let anchors = 0;
  let aliases = 0;
  visit(doc, {
    Alias() { aliases += 1; },
    Node(_key, node) { if (!isAlias(node) && node.anchor) anchors += 1; if (node.tag && !/^tag:yaml\.org,2002:(?:str|int|float|bool|null|map|seq|merge)$/.test(String(node.tag)) && node.tag !== "!") warn("custom_tag"); },
  });
  if (aliases > limits.maxAliases || anchors > limits.maxAnchors) { fail("too_many_aliases", null, null, { max: limits.maxAliases }); return result(); }
  if (warnings.some((w) => w.code === "custom_tag")) { errors.push({ severity: "blocker", code: "invalid_yaml" }); return result(); }

  let root;
  try { root = doc.toJS({ maxAliasCount: limits.maxAliases }); } catch { fail("too_many_aliases", null, null, { max: limits.maxAliases }); return result(); }
  if (!isDict(root)) { fail("not_a_mapping"); return result(); }

  // Genişletilmiş ağacın boyutu/derinliği (alias çoğaltması dahil) sınırlı.
  let nodes = 0;
  let tooDeep = false;
  let tooBig = false;
  let forbiddenKey = false;
  const walk = (value, depth) => {
    if (depth > limits.maxDepth) { tooDeep = true; return; }
    if (++nodes > limits.maxNodes) { tooBig = true; return; }
    if (Array.isArray(value)) {
      if (value.length > limits.maxListEntries * 5) { tooBig = true; return; }
      for (const item of value) { walk(item, depth + 1); if (tooDeep || tooBig) return; }
    } else if (isDict(value)) {
      for (const key of Object.keys(value)) {
        if (FORBIDDEN_KEYS.has(key)) { forbiddenKey = true; return; }
        walk(value[key], depth + 1);
        if (tooDeep || tooBig || forbiddenKey) return;
      }
    }
  };
  walk(root, 0);
  if (forbiddenKey) { fail("forbidden_key"); return result(); }
  if (tooDeep || tooBig) { fail(tooDeep ? "too_deep" : "too_large_tree"); return result(); }

  for (const key of Object.keys(root)) {
    if (TOP_ALLOWED.has(key) || key.startsWith("x-")) continue;
    fail(TOP_DANGEROUS.get(key) || "unsupported_option", null, key, { option: key });
  }
  if (own(root, "name") !== undefined && (typeof root.name !== "string" || !NAME.test(root.name))) fail("invalid_name", null, "name");

  const services = own(root, "services");
  if (!isDict(services) || Object.keys(services).length === 0) { fail("no_services"); return result(); }
  const serviceNames = Object.keys(services);
  if (serviceNames.length > limits.maxServices) fail("too_many_services", null, "services", { max: limits.maxServices, count: serviceNames.length });

  // ---- üst düzey ağlar ve volume'lar
  const namedVolumes = new Set();
  const topVolumes = own(root, "volumes");
  if (topVolumes !== undefined && topVolumes !== null) {
    if (!isDict(topVolumes)) fail("invalid_volume", null, "volumes");
    else {
      const names = Object.keys(topVolumes);
      if (names.length > limits.maxNamedVolumes) fail("too_many_volumes", null, "volumes", { max: limits.maxNamedVolumes });
      for (const name of names) {
        const def = topVolumes[name];
        if (def === null || (isDict(def) && Object.keys(def).length === 0)) { if (!NAME.test(name)) fail("invalid_name", null, `volumes.${name}`); namedVolumes.add(name); continue; }
        if (!isDict(def)) { fail("invalid_volume", null, `volumes.${name}`); continue; }
        for (const key of Object.keys(def)) {
          if (key === "external") fail("external_resource", null, `volumes.${name}`, { name });
          else if (key === "driver_opts" || key === "driver") fail("host_mount", null, `volumes.${name}`, { source: name });
          else if (key === "labels" || key === "name") fail("unsupported_option", null, `volumes.${name}.${key}`, { option: key });
          else if (!key.startsWith("x-")) fail("unsupported_option", null, `volumes.${name}.${key}`, { option: key });
        }
        if (!NAME.test(name)) fail("invalid_name", null, `volumes.${name}`);
        namedVolumes.add(name);
      }
    }
  }
  const declaredNetworks = new Set();
  const topNetworks = own(root, "networks");
  if (topNetworks !== undefined && topNetworks !== null) {
    if (!isDict(topNetworks)) fail("invalid_network", null, "networks");
    else {
      for (const name of Object.keys(topNetworks)) {
        const def = topNetworks[name];
        if (!NAME.test(name)) fail("invalid_name", null, `networks.${name}`);
        declaredNetworks.add(name);
        if (def === null || (isDict(def) && Object.keys(def).length === 0)) continue;
        if (!isDict(def)) { fail("invalid_network", null, `networks.${name}`); continue; }
        for (const key of Object.keys(def)) {
          if (key === "external") fail("external_resource", null, `networks.${name}`, { name });
          else if (key === "driver" && def.driver === "bridge") continue;
          else if (!key.startsWith("x-")) fail("network_option", null, `networks.${name}.${key}`, { name, option: key });
        }
      }
    }
  }

  // ---- servisler
  const usedVolumes = new Set();
  let totalMemoryMb = 0;
  const outServices = [];
  const publicPorts = [];
  for (const name of serviceNames) {
    const body = services[name];
    const at = `services.${name}`;
    if (!NAME.test(name) || name.length > limits.maxNameLength) { fail("invalid_name", name, at); continue; }
    if (!isDict(body)) { fail("invalid_service", name, at); continue; }
    for (const key of Object.keys(body)) {
      if (SERVICE_ALLOWED.has(key) || key.startsWith("x-")) continue;
      fail(SERVICE_DANGEROUS.get(key) || "unsupported_option", name, `${at}.${key}`, key === "network_mode" || SERVICE_DANGEROUS.get(key) === "host_namespace" ? { option: key, value: isScalar(body[key]) ? String(body[key]) : "" } : { option: key });
    }
    const image = own(body, "image");
    const build = own(body, "build");
    if (image === undefined && build === undefined) fail("no_source", name, at);
    if (image !== undefined && (typeof image !== "string" || !image.trim() || image.length > 300 || /\s/.test(image))) fail("invalid_image", name, `${at}.image`);
    if (build !== undefined) checkBuild(name, build, at, fail, limits);

    // Tehlikeli değerler: izin listesinde olsa bile değerle reddedilenler.
    const securityOpt = own(body, "security_opt");
    if (securityOpt !== undefined) {
      const list = Array.isArray(securityOpt) ? securityOpt : [securityOpt];
      for (const entry of list) {
        const text = String(entry).trim();
        if (!/^no-new-privileges(?:[:=]true)?$/i.test(text)) fail(/unconfined|disable/i.test(text) ? "unconfined_security" : "security_opt", name, `${at}.security_opt`, { option: text.slice(0, 80) });
      }
    }
    for (const key of ["tty", "stdin_open", "init", "read_only"]) {
      const v = own(body, key);
      if (v !== undefined && typeof v !== "boolean" && !/^(?:true|false)$/i.test(String(v))) fail("invalid_value", name, `${at}.${key}`, { option: key });
    }
    const capDrop = own(body, "cap_drop");
    if (capDrop !== undefined && !(Array.isArray(capDrop) && capDrop.every((c) => typeof c === "string" && /^[A-Z_]+$/.test(c)))) fail("invalid_value", name, `${at}.cap_drop`, { option: "cap_drop" });

    const exposed = checkExpose(name, own(body, "expose"), at, fail);
    publicPorts.push(...exposed.map((port) => ({ service: name, port })));
    checkVolumes(name, own(body, "volumes"), at, { fail, namedVolumes, usedVolumes, limits, topVolumes });
    checkEnvironment(name, own(body, "environment"), at, fail, limits);
    checkEnvFile(name, own(body, "env_file"), at, fail, limits);
    checkLabels(name, own(body, "labels"), at, fail, limits);
    checkNetworks(name, own(body, "networks"), at, fail, declaredNetworks);
    checkDependsOn(name, own(body, "depends_on"), at, fail, serviceNames);
    checkStrings(name, body, at, fail);

    const tmpfs = own(body, "tmpfs");
    if (tmpfs !== undefined) {
      const list = Array.isArray(tmpfs) ? tmpfs : [tmpfs];
      if (!list.every((e) => typeof e === "string" && /^\/[^\s:]*$/.test(e.trim()))) fail("invalid_value", name, `${at}.tmpfs`, { option: "tmpfs" });
    }
    const shm = own(body, "shm_size");
    if (shm !== undefined) { const mb = memoryToMb(shm); if (mb === null || mb > limits.maxShmMb) fail("resource_limit", name, `${at}.shm_size`, { option: "shm_size", max: `${limits.maxShmMb}m` }); }
    const ulimits = own(body, "ulimits");
    if (ulimits !== undefined && !(isDict(ulimits) && Object.keys(ulimits).every((k) => ["nofile", "nproc", "core", "stack"].includes(k)))) fail("invalid_value", name, `${at}.ulimits`, { option: "ulimits" });
    const pull = own(body, "pull_policy");
    if (pull !== undefined && !["always", "missing", "never", "build", "if_not_present"].includes(String(pull))) fail("invalid_value", name, `${at}.pull_policy`, { option: "pull_policy" });
    const platform = own(body, "platform");
    if (platform !== undefined && !/^linux\/(?:amd64|arm64)(?:\/v\d)?$/.test(String(platform))) fail("invalid_value", name, `${at}.platform`, { option: "platform" });

    totalMemoryMb += checkResources(name, body, at, fail, warn, limits);
    outServices.push({ name, image: typeof image === "string" ? image.trim() : null, build: build !== undefined, expose: exposed });
  }
  if (totalMemoryMb > limits.maxMemoryMbTotal) fail("resource_limit", null, "services", { option: "memory_total", max: `${limits.maxMemoryMbTotal}m` });
  for (const volume of namedVolumes) if (!usedVolumes.has(volume)) warn("unused_volume", null, { volume });

  summary = { services: outServices, publicPorts, namedVolumes: [...namedVolumes] };
  return result();
}

function checkBuild(service, build, at, fail, limits) {
  const options = typeof build === "string" ? { context: build } : build;
  if (!isDict(options)) { fail("invalid_value", service, `${at}.build`, { option: "build" }); return; }
  for (const key of Object.keys(options)) {
    if (BUILD_ALLOWED.has(key) || key.startsWith("x-")) continue;
    fail(BUILD_DANGEROUS.get(key) || "build_option", service, `${at}.build.${key}`, { option: key });
  }
  const context = own(options, "context") ?? ".";
  if (!isSafeRelativePath(String(context)) && String(context).trim() !== "") fail("build_context_escape", service, `${at}.build.context`, { context: String(context).slice(0, 120) });
  const dockerfile = own(options, "dockerfile");
  if (dockerfile !== undefined && !isSafeRelativePath(String(dockerfile))) fail("build_context_escape", service, `${at}.build.dockerfile`, { context: String(dockerfile).slice(0, 120) });
  const args = own(options, "args");
  if (args !== undefined) checkEnvironment(service, args, `${at}.build`, fail, limits);
  const target = own(options, "target");
  if (target !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(String(target))) fail("invalid_value", service, `${at}.build.target`, { option: "target" });
}

function checkExpose(service, value, at, fail) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) { fail("invalid_value", service, `${at}.expose`, { option: "expose" }); return []; }
  const ports = [];
  for (const entry of value) {
    const text = String(entry).trim();
    if (!/^\d{1,5}(?:\/(?:tcp|udp))?$/.test(text) || Number.parseInt(text, 10) < 1 || Number.parseInt(text, 10) > 65535) { fail("invalid_value", service, `${at}.expose`, { option: "expose" }); continue; }
    ports.push(Number.parseInt(text, 10));
  }
  return [...new Set(ports)];
}

function volumeSource(entry) {
  if (isDict(entry)) {
    const type = String(own(entry, "type") ?? "");
    return { type, source: own(entry, "source"), target: own(entry, "target"), extra: Object.keys(entry).filter((k) => !["type", "source", "target", "read_only", "volume", "tmpfs"].includes(k)) };
  }
  if (typeof entry !== "string") return null;
  const text = entry.trim();
  if (!text) return null;
  if (/^[A-Za-z]:[\\/]/.test(text)) return { type: "", source: text, target: "", extra: [] };
  const parts = text.split(":");
  if (parts.length === 1) return { type: "volume", source: undefined, target: parts[0], extra: [] };
  return { type: "", source: parts[0], target: parts[1], extra: parts.length > 3 ? ["mode"] : [] };
}

function checkVolumes(service, value, at, ctx) {
  const { fail, namedVolumes, usedVolumes, limits } = ctx;
  if (value === undefined) return;
  if (!Array.isArray(value)) { fail("invalid_value", service, `${at}.volumes`, { option: "volumes" }); return; }
  if (value.length > limits.maxListEntries) { fail("too_many_entries", service, `${at}.volumes`, { max: limits.maxListEntries }); return; }
  for (const entry of value) {
    const ref = volumeSource(entry);
    if (!ref) { fail("invalid_value", service, `${at}.volumes`, { option: "volumes" }); continue; }
    const target = typeof ref.target === "string" ? ref.target : "";
    if (ref.type === "tmpfs") continue;
    if (ref.type === "bind" || ref.type === "npipe" || ref.type === "cluster" || ref.type === "image") {
      fail(String(ref.source ?? "").includes("docker.sock") ? "docker_socket" : "host_mount", service, `${at}.volumes`, { source: String(ref.source ?? "").slice(0, 120) });
      continue;
    }
    if (ref.extra.length > 0 && ref.type !== "volume") { fail("host_mount", service, `${at}.volumes`, { source: String(ref.source ?? "").slice(0, 120) }); continue; }
    if (ref.source === undefined || ref.source === "") {
      if (!target.startsWith("/")) fail("invalid_value", service, `${at}.volumes`, { option: "volumes" });
      continue; // adsız (anonim) volume
    }
    const source = String(ref.source);
    if (source.includes("docker.sock") || target.includes("docker.sock")) { fail("docker_socket", service, `${at}.volumes`, { source: source.slice(0, 120) }); continue; }
    if (!NAME.test(source)) { fail("host_mount", service, `${at}.volumes`, { source: source.slice(0, 120) }); continue; } // yol, ~, $, ., .. hepsi
    if (!namedVolumes.has(source)) { fail("undeclared_volume", service, `${at}.volumes`, { volume: source }); continue; }
    if (!target.startsWith("/")) { fail("invalid_value", service, `${at}.volumes`, { option: "volumes" }); continue; }
    usedVolumes.add(source);
  }
}

function envList(value) {
  if (Array.isArray(value)) return value.map((e) => (typeof e === "string" ? (e.indexOf("=") < 0 ? [e, ""] : [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]) : null));
  if (isDict(value)) return Object.entries(value).map(([k, v]) => [k, isScalar(v) ? (v == null ? "" : String(v)) : null]);
  return null;
}

function checkEnvironment(service, value, at, fail, limits) {
  if (value === undefined) return;
  const entries = envList(value);
  if (!entries || entries.length > limits.maxListEntries) { fail(entries ? "too_many_entries" : "invalid_value", service, `${at}.environment`, { option: "environment", max: limits.maxListEntries }); return; }
  for (const entry of entries) {
    if (!entry || !ENV_NAME.test(entry[0]) || entry[0].length > 200 || entry[1] === null || entry[1].length > 10_000) { fail("invalid_value", service, `${at}.environment`, { option: "environment" }); return; }
  }
}

function checkEnvFile(service, value, at, fail, limits) {
  if (value === undefined) return;
  const list = Array.isArray(value) ? value : [value];
  if (list.length > 10) { fail("too_many_entries", service, `${at}.env_file`, { max: 10 }); return; }
  for (const entry of list) {
    const path = isDict(entry) ? own(entry, "path") : entry;
    if (!isSafeRelativePath(String(path ?? ""))) fail("build_context_escape", service, `${at}.env_file`, { context: String(path ?? "").slice(0, 120) });
  }
}

function checkLabels(service, value, at, fail, limits) {
  if (value === undefined) return;
  const entries = envList(value);
  if (!entries || entries.length > limits.maxListEntries) { fail("invalid_value", service, `${at}.labels`, { option: "labels" }); return; }
  // Yönlendirme etiketleri başka kiracının alan adını/yolunu ele geçirebilir; Coolify kendi etiketlerini üretir.
  for (const entry of entries) {
    if (!entry || /^(?:traefik|caddy|coolify|dev\.dokploy|com\.docker\.compose|com\.centurylinklabs)(?:[._]|$)/i.test(entry[0])) { fail("routing_labels", service, `${at}.labels`, { label: entry ? entry[0].slice(0, 80) : "" }); return; }
  }
}

function checkNetworks(service, value, at, fail, declared) {
  if (value === undefined) return;
  const names = Array.isArray(value) ? value : isDict(value) ? Object.keys(value) : null;
  if (!names) { fail("invalid_network", service, `${at}.networks`); return; }
  for (const name of names) {
    if (typeof name !== "string" || !(SEPARATE_NETWORKS.has(name) || declared.has(name))) fail("undeclared_network", service, `${at}.networks`, { name: String(name).slice(0, 60) });
  }
  if (isDict(value)) {
    for (const [name, cfg] of Object.entries(value)) {
      if (cfg !== null && !(isDict(cfg) && Object.keys(cfg).every((k) => k === "aliases"))) fail("network_option", service, `${at}.networks.${name}`, { name, option: "config" });
    }
  }
}

function checkDependsOn(service, value, at, fail, serviceNames) {
  if (value === undefined) return;
  const names = Array.isArray(value) ? value : isDict(value) ? Object.keys(value) : null;
  if (!names || names.some((n) => !serviceNames.includes(n))) fail("invalid_value", service, `${at}.depends_on`, { option: "depends_on" });
}

/** command/entrypoint/healthcheck gibi metin alanlarının türü; değerler ayrıca sınırlandırılır. */
function checkStrings(service, body, at, fail) {
  for (const key of ["command", "entrypoint", "working_dir", "user", "hostname", "restart", "stop_signal", "stop_grace_period"]) {
    const v = own(body, key);
    if (v === undefined) continue;
    const ok = key === "command" || key === "entrypoint"
      ? typeof v === "string" || (Array.isArray(v) && v.every(isScalar))
      : isScalar(v) && typeof v !== "object";
    if (!ok || String(JSON.stringify(v)).length > 20_000) fail("invalid_value", service, `${at}.${key}`, { option: key });
  }
  const user = own(body, "user");
  if (user !== undefined && /^(?:0|root)(?::|$)/.test(String(user).trim()) === false && !/^[A-Za-z0-9_.:$-]+$/.test(String(user))) fail("invalid_value", service, `${at}.user`, { option: "user" });
  const restart = own(body, "restart");
  if (restart !== undefined && !/^(?:no|always|unless-stopped|on-failure(?::\d+)?)$/.test(String(restart))) fail("invalid_value", service, `${at}.restart`, { option: "restart" });
  const health = own(body, "healthcheck");
  if (health !== undefined) {
    if (!isDict(health) || Object.keys(health).some((k) => !["test", "interval", "timeout", "retries", "start_period", "start_interval", "disable"].includes(k))) fail("invalid_value", service, `${at}.healthcheck`, { option: "healthcheck" });
  }
}

/** Döndürür: bu servisin bellek tavanı (MB), toplam için. */
function checkResources(service, body, at, fail, warn, limits) {
  let memoryMb = 0;
  const check = (option, value, kind) => {
    if (value === undefined) return null;
    if (kind === "cpu") {
      const n = cpuNumber(value);
      if (n === null || n > limits.maxCpusPerService) fail("resource_limit", service, `${at}.${option}`, { option, max: String(limits.maxCpusPerService) });
      return n;
    }
    const mb = memoryToMb(value);
    if (mb === null || mb > limits.maxMemoryMbPerService) fail("resource_limit", service, `${at}.${option}`, { option, max: `${limits.maxMemoryMbPerService}m` });
    return mb;
  };
  check("cpus", own(body, "cpus"), "cpu");
  const memLimit = check("mem_limit", own(body, "mem_limit"), "mem");
  check("mem_reservation", own(body, "mem_reservation"), "mem");
  check("memswap_limit", own(body, "memswap_limit"), "mem");
  const pids = own(body, "pids_limit");
  if (pids !== undefined && (!Number.isInteger(Number(pids)) || Number(pids) < 1 || Number(pids) > 4096)) fail("resource_limit", service, `${at}.pids_limit`, { option: "pids_limit", max: "4096" });
  if (memLimit) memoryMb = memLimit;

  const deploy = own(body, "deploy");
  if (deploy !== undefined) {
    if (!isDict(deploy)) { fail("invalid_value", service, `${at}.deploy`, { option: "deploy" }); return memoryMb; }
    for (const key of Object.keys(deploy)) if (!DEPLOY_ALLOWED.has(key) && !key.startsWith("x-")) fail("unsupported_option", service, `${at}.deploy.${key}`, { option: `deploy.${key}` });
    const replicas = own(deploy, "replicas");
    if (replicas !== undefined && (!Number.isInteger(Number(replicas)) || Number(replicas) < 0 || Number(replicas) > limits.maxReplicas)) fail("resource_limit", service, `${at}.deploy.replicas`, { option: "replicas", max: String(limits.maxReplicas) });
    const resources = own(deploy, "resources");
    if (resources !== undefined) {
      if (!isDict(resources) || Object.keys(resources).some((k) => !["limits", "reservations"].includes(k))) fail("invalid_value", service, `${at}.deploy.resources`, { option: "resources" });
      else for (const group of ["limits", "reservations"]) {
        const values = own(resources, group);
        if (values === undefined) continue;
        if (!isDict(values) || Object.keys(values).some((k) => !["cpus", "memory", "pids"].includes(k))) { fail("invalid_value", service, `${at}.deploy.resources.${group}`, { option: group }); continue; }
        check(`deploy.resources.${group}.cpus`, own(values, "cpus"), "cpu");
        const mb = check(`deploy.resources.${group}.memory`, own(values, "memory"), "mem");
        if (group === "limits" && mb) memoryMb = Math.max(memoryMb, mb);
      }
    }
  }
  if (memoryMb === 0) warn("no_memory_limit", service);
  return memoryMb;
}

/** Hata listesi -> kullanıcıya dönecek kısa, sınırlı yapı (sızıntı yok: değerler zaten kısaltıldı). */
export function composeErrorDetails(validation, max = 20) {
  return validation.errors.slice(0, max).map(({ code, service, path, params }) => ({ code, ...(service ? { service } : {}), ...(path ? { path } : {}), ...(params ? { params } : {}) }));
}
