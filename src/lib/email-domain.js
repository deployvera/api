import dns from "node:dns/promises";

const LOOKUP_TIMEOUT_MS = 2000;
const POSITIVE_TTL_MS = 6 * 3600 * 1000;
const NEGATIVE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX = 5000;
// Resolver codes that mean "the name has no such record" (authoritative answer).
const NO_RECORD = new Set(["ENOTFOUND", "ENODATA"]);

const withTimeout = (promise, ms) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("DNS timeout"), { code: "ETIMEOUT" })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/**
 * Cheap bot filter: a mail domain without MX (or A/AAAA fallback) cannot receive
 * mail. Anything other than a definitive "no record" answer (timeout, SERVFAIL,
 * resolver outage) fails open so real users are never blocked by DNS trouble.
 * The resolver is injectable for tests.
 */
export function createEmailDomainChecker({
  resolver = dns,
  timeoutMs = LOOKUP_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  const cache = new Map();

  const lookup = async (name) => {
    let sawDefinitiveMiss = true;
    const attempt = async (fn) => {
      try {
        return { records: await withTimeout(fn(name), timeoutMs) };
      } catch (error) {
        if (!NO_RECORD.has(error?.code)) sawDefinitiveMiss = false;
        return { records: [] };
      }
    };
    const { records: mx } = await attempt((n) => resolver.resolveMx(n));
    if (mx.length) {
      // RFC 7505 null MX ("0 .") explicitly declares that the domain takes no mail.
      const usable = mx.filter((record) => record.exchange && record.exchange !== ".");
      return usable.length ? "ok" : "unreachable";
    }
    const [a, aaaa] = await Promise.all([
      attempt((n) => resolver.resolve4(n)),
      attempt((n) => resolver.resolve6(n)),
    ]);
    if (a.records.length || aaaa.records.length) return "ok";
    return sawDefinitiveMiss ? "unreachable" : "unknown";
  };

  return async function check(email) {
    const domain = String(email ?? "").trim().toLowerCase().split("@")[1];
    if (!domain) return { ok: false, reason: "EMAIL_DOMAIN_UNREACHABLE" };
    const hit = cache.get(domain);
    if (hit && hit.expiresAt > now()) return { ok: hit.ok };
    let verdict;
    try {
      verdict = await lookup(domain);
    } catch {
      verdict = "unknown";
    }
    if (verdict === "unknown") return { ok: true, failOpen: true }; // never cached
    const ok = verdict === "ok";
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(domain, { ok, expiresAt: now() + (ok ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS) });
    return ok ? { ok: true } : { ok: false, reason: "EMAIL_DOMAIN_UNREACHABLE" };
  };
}

const defaultChecker = createEmailDomainChecker();

/** Express handlers use this; EMAIL_DOMAIN_CHECK=off disables it. */
export const checkEmailDomain = (email) =>
  process.env.EMAIL_DOMAIN_CHECK === "off" ? Promise.resolve({ ok: true }) : defaultChecker(email);
