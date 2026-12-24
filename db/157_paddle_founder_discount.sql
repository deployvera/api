-- 157 — Paddle kurucu indirimi yapılandırması (ilk 10 müşteri, %50).
-- Ortam değişkeni PADDLE_FOUNDER_DISCOUNT_ID tanımlı değilse buradan okunur.

CREATE TABLE IF NOT EXISTS paddle_discount_config (
    key TEXT PRIMARY KEY,
    discount_id TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO paddle_discount_config (key, discount_id)
VALUES ('founder', 'dsc_replaceme')
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION paddle_founder_discount_id()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT discount_id FROM paddle_discount_config WHERE key = 'founder' LIMIT 1;
$$;

REVOKE ALL ON TABLE paddle_discount_config FROM PUBLIC;
REVOKE ALL ON FUNCTION paddle_founder_discount_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION paddle_founder_discount_id() TO hosting_app;
