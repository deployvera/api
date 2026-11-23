// SIGTERM/SIGINT: stop accepting connections, finish in-flight requests, close idle keep-alive sockets,
// tell clients on busy keep-alive connections to reconnect ("Connection: close"), then exit.
// Without a handler Node is PID 1 in the container and ignores SIGTERM, so `docker stop` waited the whole
// grace period (30 s in Coolify) before SIGKILL; that was ~30 s of every deploy.
export function installGracefulShutdown(server, {
  signals = ["SIGTERM", "SIGINT"], forceAfterMs = 20_000, idleSweepMs = 200,
  log = console.log, exit = (code) => process.exit(code), onSignal = (s, h) => process.once(s, h), onShutdown = null,
} = {}) {
  let shuttingDown = false;
  // Every response after the signal asks the client to drop the keep-alive connection.
  server.on("request", (_req, res) => {
    const writeHead = res.writeHead;
    res.writeHead = function (...args) { if (shuttingDown && !this.headersSent) this.setHeader("Connection", "close"); return writeHead.apply(this, args); };
  });
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${signal} alındı: yeni bağlantı kabul edilmiyor, süren istekler bitirilecek`);
    const sweep = setInterval(() => server.closeIdleConnections?.(), idleSweepMs);
    const force = setTimeout(() => { log("zorla kapatılıyor"); server.closeAllConnections?.(); exit(0); }, forceAfterMs);
    sweep.unref?.(); force.unref?.();
    server.close(() => { clearInterval(sweep); clearTimeout(force); log("tüm bağlantılar kapandı"); exit(0); });
    server.closeIdleConnections?.();
    try { onShutdown?.(); } catch { /* ignore */ }
  };
  for (const s of signals) onSignal(s, () => shutdown(s));
  return { shutdown, get closing() { return shuttingDown; } };
}
