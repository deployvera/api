// Gitea webhook relay: ham gövdeyi ve yalnız Gitea başlıklarını allowlist'teki hedefe iletir.
// İmza doğrulaması hedefte yapılır; rölenin kendisi kimlik doğrulamaz, gövdeyi ayrıştırmaz/loglamaz.
const FORWARD_HEADER = /^(x-gitea-|x-gogs-|x-hub-signature|content-type$)/i;
const TIMEOUT_MS = 30_000;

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
    const label = `[gitea-relay] ${req.params.target} ${event}`;
    // Gitea teslimat zaman aşımı kısa (varsayılan 5 sn): hemen 202 dön, iletimi arka planda yap.
    res.status(202).json({ status: "Relay accepted" });
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(Object.assign(new Error("timeout"), { name: "TimeoutError" })), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: "POST", headers: forwardHeaders(req.headers), body, redirect: "manual", signal: abort.signal,
      });
      await response.arrayBuffer().catch(() => {});
      log(`${label} ${response.status} ${Date.now() - started}ms`);
    } catch (error) {
      const reason = error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "error";
      log(`${label} ${reason} ${Date.now() - started}ms`);
    } finally { clearTimeout(timer); }
  };
}
