/** Return safe reason codes, never log excerpts, paths or environment values. */
export function buildFailureDiagnosis(raw) {
  let entries = raw;
  if (typeof raw === "string") {
    try { entries = JSON.parse(raw); } catch { /* Plain text logs. */ }
  }
  const text = Array.isArray(entries)
    ? entries.map((entry) => entry?.output || "").join("\n")
    : String(entries || "");
  const patterns = [
    ["database_credentials", /SASL:.*client password must be a string|password authentication failed|WRONGPASS|NOAUTH Authentication required|ER_ACCESS_DENIED_ERROR/i],
    ["dns", /\bEAI_AGAIN\b|\bENOTFOUND\b|getaddrinfo/i],
    ["database_unreachable", /\bECONNREFUSED\b|\bETIMEDOUT\b|\bEHOSTUNREACH\b|\bENETUNREACH\b/i],
    ["database_schema", /relation .* does not exist|\bP202[12]\b|no such table|Unknown column/i],
    // Prisma migrate satırları: P1001/P1000 yalnız `prisma migrate` bağlamında sınıflanır (git "Authentication failed" ile çakışmasın).
    ["database_unreachable", /^(?=[\s\S]*prisma migrate)[\s\S]*?(?:\bP1001\b|Can't reach database server)/i],
    ["database_credentials", /^(?=[\s\S]*prisma migrate)[\s\S]*?(?:\bP1000\b|Authentication failed)/i],
    ["port", /\bEADDRINUSE\b|listen EACCES/i],
    ["disk", /\bENOSPC\b|no space left on device/i],
    ["permissions", /\bEACCES\b|\bEPERM\b|\bEROFS\b|Read-only file system|cannot create .*: Permission denied/i],
    ["source_transfer", /RPC failed|curl \d+ .*transfer closed|early EOF|fetch-pack: invalid index-pack output|unexpected disconnect while reading sideband packet|connection (?:reset|timed out).*git|unable to read data from the transport connection/i],
    // Eski Node nedeniyle yerel bağlantı (rolldown/swc) yüklenemedi: kök neden Node sürümü, paket değil.
    ["node_version", /EBADENGINE[\s\S]*?(?:Cannot find native binding|Cannot find module ['"]@(?:rolldown|rollup)\/|Failed to load SWC)|require\(\) of ES Module[\s\S]{0,200}not supported/i],
    ["native_dependency", /Cannot find native binding|Cannot find module ['"]@(?:rolldown|rollup)\/(?:binding|rollup)-|Failed to load SWC binary/i],
    ["missing_start", /Missing script:\s*["']?start|No start command (?:could be )?found|(?:ba|da|z|k)?sh: -c: (?:option )?requires an argument|exec: "": executable file not found|exec: no command specified|OCI runtime .*exec: ""/i],
    ["node_version", /\brequires?\b[^\n]{0,80}\bNode\.js|Node\.js v\d+\.\d+\.\d+ is not supported|Unsupported engine|EBADENGINE|\bnode\b[^\n]{0,40}\bversion\b[^\n]{0,40}(?:not supported|unsupported)/i],
    ["memory", /JavaScript heap out of memory|Allocation failed.*heap|(?:exit|exited|exit code)\s*:?\s*137\b|OOMKilled|\bKilled\b|out of memory/i],
    ["source_access", /Authentication failed|Permission denied \(publickey\)|Repository not found|could not read Username|fatal:.*(?:unable to access|could not read)/i],
    ["dependencies", /npm (?:ERR!|error) code (?:ERESOLVE|ETARGET|EINTEGRITY|ELOCKVERIFY)|npm ci.*(?:only install|in sync)|ERR_PNPM_OUTDATED_LOCKFILE|frozen.lockfile.*(?:fail|outdated)/i],
    // Statik mod: yayın klasörü derleme çıktısında yok (COPY --from=<build> /app/<klasör> . adımı). Ortam değişkeni hatasıyla karışmasın.
    ["publish_directory", /failed to calculate checksum of ref [^\n]*"\/app\/[^"\n]*": not found/i],
    ["configuration", /(?:Missing|required|not set).*environment variable|environment variable.*(?:missing|required|not set)|Invalid environment variables|Missing required env\b|Eksik ortam de\S*kenleri|Remote branch .* not found in upstream|cat: can't open .*No such file or directory|COPY failed: file not found|failed to compute cache key:.*not found/i],
    // Başlangıçta zorunlu ortam değişkeni yok (zod/envalid/elle yazılmış denetimler; 2026-11 gerçek loglar).
    ["configuration", /expected string, received undefined|Ge[çc]ersiz ortam yap[ıi]land[ıi]rmas[ıi]|\b[A-Z][A-Z0-9_]{2,} (?:tan[ıi]ml[ıi] de[ğg]il|is not (?:set|defined)|is required|must be (?:set|defined|provided))\b/],
    // Dockerfile CMD/ENTRYPOINT geçersiz JSON dizi: kabuk "[sh," gibi bir komut arar (exit 127).
    ["missing_start", /\/bin\/(?:ba)?sh: (?:\d+: )?\[[^\s\]]*: not found/],
    ["missing_module", /(?:sh|bash): (?:line \d+: )?(?:\d+: )?[\w@./-]{1,60}: (?:command )?not found[\s\S]{0,400}exit code: 127\b/i],
    ["dependencies", /error: externally-managed-environment/],
    ["missing_module", /Cannot find module|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|ModuleNotFoundError: No module named|\bCLI not found\b|: command not found\b/i],
    ["compile", /\b(?:IndentationError|TabError): /],
    ["compile", /Type error:|error TS\d+|Failed to compile|Module not found:|Could not resolve|SyntaxError:|Build failed with \d+ error/i],
    // Sarmalayıcı satırlar: kök neden bulunamazsa kullanılır.
    ["database_schema", /^(?=[\s\S]*prisma migrate)/i],
    // Konteyner açılışta hata fırlattı: port değil, uygulama kodu (Traceback / yakalanmamış hata / panic).
    ["startup_error", /Container logs:[\s\S]*?(?:Traceback \(most recent call last\)|^\s*(?:Uncaught )?(?:[A-Z][A-Za-z]*)?Error(?: \[[A-Z_]+\])?: |^panic: |Unhandled(?:PromiseRejection| exception)|^\s*throw (?:new )?\w)/m],
    ["port", /New container is not healthy, rolling back to the old container/i],
    ["missing_start", /New container exited or is restart-looping[^\n]*exit code=0/i],
    ["native_dependency", /process "[^"\n]*apt-get install[^"\n]*" did not complete successfully|E: Unable to locate package/],
    ["compile", /process "[^"\n]*\b(?:npm|yarn|pnpm)(?:\s+run)?\s+build\b[^"\n]*" did not complete successfully/i],
  ];
  const match = patterns.find(([, pattern]) => pattern.test(text));
  return { code: match?.[0] || "unknown", confidence: match ? "detected" : "possible" };
}

const AUTH_SIGNATURE = /Authentication failed|Permission denied \(publickey\)|Repository not found|could not read Username|returned error: 40[0-9]/i;
const PLATFORM_SIGNATURE = /returned error: 50[234]\b|\b50[234]\b.*(?:Gateway|Service Unavailable|Time-?out)|Failed to connect to .* port \d+|Couldn't connect to server|Connection (?:timed out|refused|reset by peer)|Operation timed out|Could not resolve host|GITEA_UNAVAILABLE/i;

/**
 * `source_access` hatası platform tarafında mı (iç Gitea proxy 5xx / bağlantı kurulamadı;
 * docs/kb/deployvera-build-hatalari.json `source_access_platform`)? Kimlik/yetki imzası varsa
 * (Authentication failed, Repository not found, 401/403/404 ...) asla platform sayılmaz.
 */
export function isPlatformSourceAccessFailure(raw) {
  if (buildFailureDiagnosis(raw).code !== "source_access") return false;
  let entries = raw;
  if (typeof raw === "string") {
    try { entries = JSON.parse(raw); } catch { /* Plain text logs. */ }
  }
  const text = Array.isArray(entries) ? entries.map((entry) => entry?.output || "").join("\n") : String(entries || "");
  return !AUTH_SIGNATURE.test(text) && PLATFORM_SIGNATURE.test(text);
}
