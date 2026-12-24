-- 077 — Yalnızca eşlenmiş yönetici telefonları için kısa ömürlü olmayan,
-- fakat tek tek iptal edilebilen cihaz kimliği. Ham erişim belirteci asla
-- saklanmaz; yalnız SHA-256 özeti tutulur.

CREATE TABLE IF NOT EXISTS admin_mobile_pairings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_mobile_pairings_active_idx
  ON admin_mobile_pairings (admin_id, expires_at)
  WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS admin_mobile_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 80),
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  revoked_at timestamptz,
  revoked_reason text
);

CREATE UNIQUE INDEX IF NOT EXISTS admin_mobile_devices_one_active_per_admin
  ON admin_mobile_devices (admin_id)
  WHERE revoked_at IS NULL;
