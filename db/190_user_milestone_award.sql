-- 190 — 100. aktif doğrulanmış kullanıcıya hediye: ömür boyu %50 indirim (tüm paketler).
--
-- Sayım: role='user', status='ACTIVE' (askıdakiler ve doğrulanmamışlar sayılmaz), email_verified.
-- Tetik: e-posta doğrulaması başarılı olduğunda API award_user_milestone(user) çağırır; sayı eşiğe
-- ulaşmışsa ve bu kilometre taşı henüz verilmemişse doğrulayan kullanıcı kazanır (tek kazanan: PK +
-- danışma kilidi). Askıdan dönen hesap sayıyı eşiğe taşırsa ödül bir sonraki doğrulamada verilir.
--
-- Hediye, mevcut kurucu indirimi altyapısıyla uygulanır: users.founder_discount_percent = 50 olduğunda
-- claim_founder_discount her yeni siparişte 50 döndürür (IBAN faturaları services.discount_percent ile
-- ömür boyu %50). Kilometre taşı ödülü kurucu kontenjanını (10) TÜKETMEZ: kontenjan sayımı
-- milestone_award IS NULL olanlarla yapılır. Paddle tarafı: paddle-billing.js ödül sahibine kurucu
-- indirim kimliğini kontenjan durumundan bağımsız uygular (Paddle'daki kullanım sınırı geçerli kalır).
--
-- Geri almak: DROP FUNCTION award_user_milestone(uuid, integer); DROP TABLE user_milestone_awards;
--   ALTER TABLE users DROP COLUMN milestone_award; db/023'teki iki fonksiyonu yeniden uygulayın.

ALTER TABLE users ADD COLUMN IF NOT EXISTS milestone_award text;

CREATE TABLE IF NOT EXISTS user_milestone_awards (
    milestone integer PRIMARY KEY CHECK (milestone > 0),
    user_id uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    awarded_at timestamptz NOT NULL DEFAULT NOW(),
    active_users_at_award integer NOT NULL,
    discount_percent numeric(5, 2) NOT NULL CHECK (discount_percent BETWEEN 0 AND 100)
);
ALTER TABLE user_milestone_awards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE user_milestone_awards FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hosting_app') THEN
    EXECUTE 'REVOKE ALL ON TABLE user_milestone_awards FROM hosting_app';
  END IF;
END $$;

-- Kurucu kontenjanı: kilometre taşı ödülleri sayılmaz (yalnız bu iki satır db/023'ten farklı).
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
    FROM users WHERE founder_discount_percent > 0 AND milestone_award IS NULL;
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
    WHERE founder_discount_percent > 0 AND milestone_award IS NULL;
$$;

CREATE OR REPLACE FUNCTION award_user_milestone(p_user_id uuid, p_milestone integer DEFAULT 100)
RETURNS TABLE (
    milestone integer,
    active_users integer,
    recipient_email text,
    recipient_name text,
    recipient_language text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_count integer;
    v_user users%ROWTYPE;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'USER_MILESTONE_SERVER_ONLY';
    END IF;
    IF p_milestone IS NULL OR p_milestone <= 0 THEN
        RETURN;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('deployvera:user-milestone', p_milestone));

    IF EXISTS (SELECT 1 FROM user_milestone_awards a WHERE a.milestone = p_milestone) THEN
        RETURN;
    END IF;

    SELECT * INTO v_user FROM users u
    WHERE u.id = p_user_id AND u.role = 'user' AND u.status = 'ACTIVE' AND u.email_verified IS TRUE
      AND u.milestone_award IS NULL
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN;
    END IF;

    SELECT count(*)::integer INTO v_count
    FROM users u WHERE u.role = 'user' AND u.status = 'ACTIVE' AND u.email_verified IS TRUE;
    IF v_count < p_milestone THEN
        RETURN;
    END IF;

    INSERT INTO user_milestone_awards (milestone, user_id, active_users_at_award, discount_percent)
    VALUES (p_milestone, p_user_id, v_count, 50);

    UPDATE users
    SET founder_discount_percent = GREATEST(founder_discount_percent, 50),
        founder_discount_awarded_at = COALESCE(founder_discount_awarded_at, NOW()),
        milestone_award = 'USER_' || p_milestone,
        updated_at = NOW()
    WHERE id = p_user_id;

    RETURN QUERY SELECT
        p_milestone,
        v_count,
        v_user.email::text,
        v_user.name::text,
        COALESCE(
            NULLIF(lower(trim(v_user.preferred_language)), ''),
            CASE WHEN geo_normalize_country_code(COALESCE(v_user.signup_country_code, v_user.country)) = 'TR' THEN 'tr' ELSE 'en' END
        );
END;
$$;

REVOKE ALL ON FUNCTION award_user_milestone(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION award_user_milestone(uuid, integer) TO hosting_app;

-- Paddle ödemesinde ödül sahibini tanımak için (yalnız kendi satırı; sunucu tarafı).
CREATE OR REPLACE FUNCTION user_has_milestone_award(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT EXISTS (SELECT 1 FROM users WHERE id = p_user_id AND milestone_award IS NOT NULL);
$$;
REVOKE ALL ON FUNCTION user_has_milestone_award(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION user_has_milestone_award(uuid) TO hosting_app;
