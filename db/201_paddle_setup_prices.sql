-- 201 — Tek seferlik kurulum hizmetleri (Canlıya alma) için Paddle fiyat kimliği.
-- Fiyat kimliği, Paddle'da vergi kategorisi onaylanıp ürün açıldıktan sonra bu tabloya yazılır; satır yoksa
-- uç nokta PADDLE_PRICE_NOT_CONFIGURED döner ve hiçbir ödeme başlatılmaz.
CREATE TABLE IF NOT EXISTS paddle_setup_prices (
    package_id TEXT PRIMARY KEY CHECK (package_id IN ('golive')),
    price_id   TEXT NOT NULL CHECK (price_id ~ '^pri_[a-z0-9]+$'),
    product_id TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
REVOKE ALL ON TABLE paddle_setup_prices FROM PUBLIC;

CREATE OR REPLACE FUNCTION paddle_setup_price_id(p_package text)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT price_id FROM paddle_setup_prices WHERE package_id = p_package LIMIT 1;
$$;

REVOKE ALL ON FUNCTION paddle_setup_price_id(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION paddle_setup_price_id(text) TO hosting_app;
