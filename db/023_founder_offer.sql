-- 023 — İlk 10 gerçek müşteri için ömür boyu %50 kurucu indirimi.
--
-- Kontenjan kullanıcı bazında ve atomik ayrılır. Sipariş sınırına gelmek için
-- e-posta doğrulaması ile eksiksiz fatura profili gerektiğinden yalnızca boş
-- hesap açarak yer tutulamaz. Admin ücretsiz olduğu için kontenjan tüketmez.

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS founder_discount_percent NUMERIC(5, 2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS founder_discount_awarded_at TIMESTAMPTZ;

ALTER TABLE services
    ADD COLUMN IF NOT EXISTS discount_percent NUMERIC(5, 2) NOT NULL DEFAULT 0;

COMMENT ON COLUMN services.unit_price IS
    'Fatura döneminin toplam bedeli: MONTHLY için bir ay, YEARLY için on iki ay.';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'users_founder_discount_range'
    ) THEN
        ALTER TABLE users ADD CONSTRAINT users_founder_discount_range
            CHECK (founder_discount_percent BETWEEN 0 AND 100);
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'services_discount_range'
    ) THEN
        ALTER TABLE services ADD CONSTRAINT services_discount_range
            CHECK (discount_percent BETWEEN 0 AND 100);
    END IF;
END
$$;

CREATE OR REPLACE FUNCTION claim_founder_discount(p_user_id uuid)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    existing numeric(5,2);
    claimed_count integer;
BEGIN
    -- Aynı anda gelen iki onuncu siparişin ikisinin de kazanmasını engeller.
    PERFORM pg_advisory_xact_lock(hashtextextended('deployvera:founder-offer', 0));

    SELECT founder_discount_percent INTO existing
    FROM users WHERE id = p_user_id FOR UPDATE;

    IF existing IS NULL THEN
        RAISE EXCEPTION 'kullanıcı bulunamadı: %', p_user_id;
    END IF;
    IF existing > 0 THEN
        RETURN existing;
    END IF;

    SELECT count(*)::integer INTO claimed_count
    FROM users WHERE founder_discount_percent > 0;
    IF claimed_count >= 10 THEN
        RETURN 0;
    END IF;

    UPDATE users
    SET founder_discount_percent = 50,
        founder_discount_awarded_at = NOW(),
        updated_at = NOW()
    WHERE id = p_user_id;

    RETURN 50;
END;
$$;

CREATE OR REPLACE FUNCTION founder_offer_status()
RETURNS TABLE(total integer, claimed integer, remaining integer, discount_percent numeric)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT 10,
           count(*)::integer,
           GREATEST(0, 10 - count(*)::integer),
           50::numeric
    FROM users
    WHERE founder_discount_percent > 0;
$$;

REVOKE ALL ON FUNCTION claim_founder_discount(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION founder_offer_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_founder_discount(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION founder_offer_status() TO hosting_app;
