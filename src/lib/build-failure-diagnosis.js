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
    ["port", /\bEADDRINUSE\b|listen EACCES/i],
    ["disk", /\bENOSPC\b|no space left on device/i],
    ["source_transfer", /RPC failed|curl \d+ .*transfer closed|early EOF|fetch-pack: invalid index-pack output|unexpected disconnect while reading sideband packet|connection (?:reset|timed out).*git|unable to read data from the transport connection/i],
    ["native_dependency", /Cannot find native binding|Cannot find module ['"]@(?:rolldown|rollup)\/(?:binding|rollup)-|Failed to load SWC binary/i],
    ["missing_start", /Missing script:\s*["']?start|No start command (?:could be )?found|(?:ba|da|z|k)?sh: -c: (?:option )?requires an argument|exec: "": executable file not found|exec: no command specified|OCI runtime .*exec: ""/i],
    ["memory", /JavaScript heap out of memory|Allocation failed.*heap|(?:exit|exited|exit code)\s*:?\s*137\b|OOMKilled|\bKilled\b|out of memory/i],
    ["source_access", /Authentication failed|Permission denied \(publickey\)|Repository not found|could not read Username|fatal:.*(?:unable to access|could not read)/i],
    ["dependencies", /npm (?:ERR!|error) code (?:ERESOLVE|ETARGET|EINTEGRITY|ELOCKVERIFY)|npm ci.*(?:only install|in sync)|ERR_PNPM_OUTDATED_LOCKFILE|frozen.lockfile.*(?:fail|outdated)/i],
    ["compile", /Type error:|error TS\d+|Failed to compile|Module not found:|Could not resolve|SyntaxError:|Build failed with \d+ error/i],
  ];
  const match = patterns.find(([, pattern]) => pattern.test(text));
  return { code: match?.[0] || "unknown", confidence: match ? "detected" : "possible" };
}
