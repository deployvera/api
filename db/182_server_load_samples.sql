-- 182 — Sunucu yükü örnekleri: müşteri hizmeti başına CPU/RAM ve platform bileşenleri.
-- Host'taki deployvera-server-load-sampler (systemd timer, 5 dk) cgroup v2 cpu.stat farkından yazar;
-- admin MCP `server_load` okur. Müşterinin hangi yükü ürettiği ile platformun kendi yükü
-- (dockerd, containerd, Coolify, DB, API, deployvera-* zamanlayıcıları) ayrı görünür.
-- Yalnız tablo sahibi okur/yazar (hosting_app erişmez). 14 günden eski satırları sampler siler.
-- Geri almak: DROP TABLE server_load_samples;

CREATE TABLE IF NOT EXISTS server_load_samples (
    id            bigserial PRIMARY KEY,
    sampled_at    timestamptz NOT NULL DEFAULT now(),
    window_seconds integer NOT NULL CHECK (window_seconds BETWEEN 1 AND 3600),
    host_cpus     integer NOT NULL CHECK (host_cpus > 0),
    load1         numeric(8, 2),
    -- 100 = tek çekirdek; host_cpus*100 = tüm makine.
    cpu_busy_pct  numeric(8, 2) NOT NULL,
    cpu_pressure_some_avg60 numeric(6, 2),
    -- {"dockerd": 70.1, "containerd": 63.0, "coolify": 110.4, "db": 30.2, ...} (çekirdek %)
    platform      jsonb NOT NULL DEFAULT '{}'::jsonb,
    -- {"<service_uuid>": {"cpu": 12.5, "mem_mb": 140}, ...}
    services      jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS server_load_samples_sampled_at_idx ON server_load_samples (sampled_at DESC);

ALTER TABLE server_load_samples ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON server_load_samples FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hosting_app') THEN
    EXECUTE 'REVOKE ALL ON server_load_samples FROM hosting_app';
    EXECUTE 'REVOKE ALL ON SEQUENCE server_load_samples_id_seq FROM hosting_app';
  END IF;
END $$;
