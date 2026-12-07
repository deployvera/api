// Gitea webhook relay: ham gövdeyi ve yalnız Gitea başlıklarını allowlist'teki hedefe iletir.
// İmza doğrulaması hedefte yapılır; rölenin kendisi kimlik doğrulamaz, gövdeyi ayrıştırmaz/loglamaz.
const FORWARD_HEADER = /^(x-gitea-|x-gogs-|x-hub-signature|content-type$)/i;

export function parseRelayTargets(raw = process.env.GITEA_WEBHOOK_RELAY_TARGETS) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    const out = {};
    for (const [key, url] of Object.entries(parsed || {})) {
      if (/^[a-z0-9_-]{1,32}$/.test(key) && /^https:\/\//.test(String(url))) out[key] = String(url);
    }
    return out;
  } catch { return {}; }
}

export function forwardHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) if (FORWARD_HEADER.test(k)) out[k] = String(v);
  return out;
}

export function createGiteaRelayHandler({ fetchImpl = fetch, getTargets = parseRelayTargets, timeoutMs = TIMEOUT_MS, log = console.info } = {}) {
  return async function giteaRelay(req, res) {
    const url = getTargets()[req.params.target];
    if (!url) return res.status(404).json({ status: "Not found" });
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const started = Date.now();
    const event = String(req.get("X-Gitea-Event") || "-").slice(0, 32);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(Object.assign(new Error("timeout"), { name: "TimeoutError" })), timeoutMs);
    try {
      const response = await fetchImpl(url, {
      });
    } catch (error) {
    } finally { clearTimeout(timer); }
  };
}
