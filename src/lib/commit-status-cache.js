// Small process-local cache also coalesces requests while Redis/provider reads are in flight.
// Only callers that have already checked deployment ownership may use this cache.
export function createCommitStatusCache({ max = 512, now = Date.now } = {}) {
  const entries = new Map();
  return async (key, load, ttlMs = 180_000, refresh = false) => {
    const previous = entries.get(key);
    if (previous?.pending) return previous.pending;
    if (!refresh && previous && previous.expires > now()) return previous.value;
    if (entries.size >= max) {
      const oldest = [...entries].find(([, entry]) => !entry.pending);
      if (oldest) entries.delete(oldest[0]);
      else return load(); // Bound memory even when every slot is in flight.
    }
    const entry = { expires: 0 };
    entries.set(key, entry);
    entry.pending = Promise.resolve().then(load).then(value => {
      entry.value = value;
      const errorTtl = value.retryAfterSeconds > 0 ? Math.max(10_000, value.retryAfterSeconds * 1000) : 10_000;
      entry.expires = now() + (value.sourceError ? Math.min(ttlMs, errorTtl) : ttlMs);
      entry.pending = null;
      return value;
    }, error => {
      if (entries.get(key) === entry) entries.delete(key);
      throw error;
    });
    return entry.pending;
  };
}
export const cachedCommitStatus = createCommitStatusCache();
