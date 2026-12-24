/*
 * Kimlik uçlarında kaba kuvvete karşı bilerek yavaşlatma (tarpit), hız sınırlarının ÖNÜNDE.
 *
 * Her deneme kapıdan geçerken sayaç peşinen +1 olur (paralel salvo da tırmanan gecikme görür);
 * yanıt 2xx ise hesap sayacı sıfırlanır, IP sayacı 1 düşer. Gecikme = min(taban * 2^(n-1), tavan),
 * n = bu denemeden ÖNCEKİ başarısız sayısı: ilk deneme 0 ms bekler. Sayaçlar pencere boyunca
 * hareketsiz kalınca sönümlenir.
 *
 * Kaynak güvenliği: bekleme zamanlayıcıyla yapılır (olay döngüsü ve DB bağlantısı tutulmaz; kapı
 * DB işinden önce çalışır), istemci kopunca zamanlayıcı iptal olur, IP başına aynı anda bekleyen
 * istek sayısı sınırlıdır (aşılırsa bekletmeden 429 + Retry-After). Durum süreç içi, boyutu sınırlı
 * LRU Map: API tek Coolify kapsayıcısı olarak çalışıyor (rate-limit.js'in süreç içi yedeği de aynı
 * varsayımda). Çoklu kopyada sayaçlar kopya başınadır, yani koruma en kötü ihtimalle kopya sayısı
 * kadar gevşer; Redis'e taşımak o zaman tek yerden değişir.
 *
 * Hesap varlığını sızdırmamak için kayıt/şifremi-unuttum uçlarında `floor` sabit taban + jitter
 * uygular; süre hesabın var olup olmadığına bağlı değildir.
 */
import crypto from "node:crypto";
import net from "node:net";

const intEnv = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};

/** IPv4 tam adres, IPv6 /64 ön eki (sıkıştırılmış biçimler açılır); tanınmayan değer olduğu gibi. */
export function ipKey(ip) {
  const raw = String(ip || "unknown").replace(/^::ffff:/i, "");
  if (net.isIPv4(raw)) return raw;
  if (!net.isIPv6(raw)) return raw;
  const [head, tail] = raw.split("::");
  const h = head ? head.split(":") : [];
  const t = tail === undefined ? [] : tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "").toLowerCase()).join(":")}::/64`;
}

const digest = (value) => crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 24);

/** Tanımlayıcıyı (e-posta, jeton, kullanıcı kimliği) sayaç anahtarına çevirir; açık metin tutulmaz. */
export const identifierKey = (value) => digest(String(value ?? "").trim().toLowerCase());

export function createTarpit({
  baseMs = intEnv(process.env.TARPIT_BASE_MS, 250),
  capMs = intEnv(process.env.TARPIT_CAP_MS, 8000),
  windowMs = intEnv(process.env.TARPIT_WINDOW_MS, 15 * 60_000),
  maxKeys = intEnv(process.env.TARPIT_MAX_KEYS, 50_000),
  maxHeldPerIp = intEnv(process.env.TARPIT_MAX_HELD_PER_IP, 10),
  // Ortak NAT arkasındaki meşru kullanıcıları korumak için IP sayacında ilk n başarısızlık bedava.
  ipGrace = intEnv(process.env.TARPIT_IP_GRACE, 4),
  floorMs = intEnv(process.env.TARPIT_FLOOR_MS, 600),
  floorJitterMs = intEnv(process.env.TARPIT_FLOOR_JITTER_MS, 300),
  enabled = process.env.TARPIT_DISABLED !== "true",
  now = Date.now,
  random = Math.random,
  // Tamamlanırsa true, istemci kopunca false. req değil res 'close': req.close gövde okununca da tetiklenir.
  sleep = (ms, res) => new Promise((resolve) => {
    const done = (ok) => { clearTimeout(timer); res.off("close", onClose); resolve(ok); };
    const onClose = () => done(false);
    const timer = setTimeout(() => done(true), ms);
    res.once("close", onClose);
  }),
  logEveryMs = 5 * 60_000,
  log = console.info,
} = {}) {
  const counters = new Map(); // anahtar -> { n, t }; ekleme sırası = LRU sırası
  const held = new Map(); // ipKey -> bekleyen istek sayısı
  const stats = { delayed: 0, delayedMs: 0, rejected: 0, floored: 0 };

  const read = (key) => {
    const entry = counters.get(key);
    if (!entry) return 0;
    if (now() - entry.t > windowMs) { counters.delete(key); return 0; }
    return entry.n;
  };
  const write = (key, n) => {
    counters.delete(key);
    if (n <= 0) return;
    counters.set(key, { n, t: now() });
    if (counters.size > maxKeys) counters.delete(counters.keys().next().value);
  };

  const delayFor = (failures) =>
    failures < 1 ? 0 : Math.min(baseMs * 2 ** Math.min(failures - 1, 20), capMs);

  const reject = (res, retryAfterSeconds) => {
    stats.rejected += 1;
    res.set("Retry-After", String(retryAfterSeconds));
    return res.status(429).json({ status: "Too many requests", code: "RATE_LIMITED", retryAfterSeconds });
  };

  /** Bekleyen istek yuvası al; doluysa false. İptal/bitişte `release` çağrılır. */
  const hold = (ip) => {
    const count = held.get(ip) ?? 0;
    if (count >= maxHeldPerIp) return null;
    held.set(ip, count + 1);
    return () => {
      const c = (held.get(ip) ?? 1) - 1;
      if (c <= 0) held.delete(ip); else held.set(ip, c);
    };
  };

  /**
   * Başarısız deneme yavaşlatıcısı. `accountFrom(req)` tanımlayıcıyı (ham değer) döndürür;
   * `ipFrom(req)` istemci IP'sidir; `name` sayaçları uç başına ayırır. DB işinden ÖNCE çalışır.
   */
  function gate({ name, accountFrom, ipFrom }) {
    return async (req, res, next) => {
      if (!enabled) return next();
      const ip = ipKey(ipFrom(req));
      const accountId = `a:${name}:${identifierKey(accountFrom(req))}`;
      const ipId = `i:${name}:${ip}`;
      const accountFails = read(accountId);
      const ipFails = Math.max(0, read(ipId) - ipGrace);
      const delay = Math.max(delayFor(accountFails), delayFor(ipFails));
      // Peşin say: paralel istekler birbirinin sayacını görür.
      write(accountId, accountFails + 1);
      write(ipId, read(ipId) + 1);
      res.once("finish", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          write(accountId, 0);
          write(ipId, read(ipId) - 1);
        }
      });
      if (delay === 0) return next();

      const release = hold(ip);
      if (!release) return reject(res, Math.ceil(capMs / 1000));
      stats.delayed += 1;
      stats.delayedMs += delay;
      const completed = await sleep(delay, res).finally(release);
      if (completed) next();
    };
  }

  /** Sabit taban + jitter: yanıtı, hesabın varlığından bağımsız bir süreden önce göndermez. */
  function floor({ ipFrom }) {
    return (req, res, next) => {
      if (!enabled) return next();
      const target = floorMs + Math.floor(random() * (floorJitterMs + 1));
      const started = now();
      const originalEnd = res.end.bind(res);
      res.end = (...args) => {
        const wait = target - (now() - started);
        if (wait <= 0 || res.writableEnded) return originalEnd(...args);
        const ip = ipKey(ipFrom(req));
        const release = hold(ip);
        // Yuva yoksa bekletme (soket tutmama kuralı); taban yalnız ek koruma.
        if (!release) return originalEnd(...args);
        stats.floored += 1;
        sleep(wait, res).then((ok) => { release(); if (ok) originalEnd(...args); });
        return res;
      };
      next();
    };
  }

  const snapshot = () => ({ ...stats, trackedKeys: counters.size, heldIps: held.size });
  if (logEveryMs > 0) {
    setInterval(() => {
      const s = snapshot();
      if (s.delayed || s.rejected || s.floored) log(`[tarpit] ${JSON.stringify(s)}`);
      stats.delayed = stats.delayedMs = stats.rejected = stats.floored = 0;
    }, logEveryMs).unref();
  }

  return { gate, floor, delayFor, snapshot };
}

export const tarpit = createTarpit();
