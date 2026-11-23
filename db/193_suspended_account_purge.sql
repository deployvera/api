-- 193 — Askıdaki hesapların verileri 30 gün sonra silinir; faturalar ve hesap kaydı kalır.
--
-- Akış (src/lib/suspended-account-purge.js, 6 saatte bir):
--   - Askıya alınmanın 23. gününde kullanıcıya uyarı e-postası (7 gün kaldı; itiraz için yanıtla).
--   - 30. günde (ve uyarıdan en az 6 gün sonra) tüm hizmetlerin uygulamaları, Compose servisleri, yönetilen
--     veritabanları ve Coolify projeleri silinir, hizmetler TERMINATED olur. Faturalar ve hesap satırı kalır:
--     hesap SUSPENDED kalır, böylece aynı e-postayla yeniden kayıt açılamaz.
--   - Hesap askıdan çıkarsa sayaç ve uyarı sıfırlanır.
-- suspended_at bu sürümle eklendi: önceden askıda olan hesapların sayacı bu migration anında başlar
-- (hiçbiri hemen silinmez; ilk olası silme 30 gün sonra).
-- Geri almak: tetikleyiciyi ve fonksiyonları kaldırın; sütunlar zararsızdır.

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS suspended_at timestamptz,
    ADD COLUMN IF NOT EXISTS purge_warned_at timestamptz,
    ADD COLUMN IF NOT EXISTS data_purged_at timestamptz;

UPDATE users SET suspended_at = NOW()
WHERE status IN ('SUSPENDED', 'BANNED') AND suspended_at IS NULL;

CREATE OR REPLACE FUNCTION trg_users_suspension_clock()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.status IN ('SUSPENDED', 'BANNED') AND OLD.status IS DISTINCT FROM NEW.status
       AND OLD.status NOT IN ('SUSPENDED', 'BANNED') THEN
        NEW.suspended_at := NOW();
        NEW.purge_warned_at := NULL;
    ELSIF NEW.status NOT IN ('SUSPENDED', 'BANNED') AND OLD.status IN ('SUSPENDED', 'BANNED') THEN
        NEW.suspended_at := NULL;
        NEW.purge_warned_at := NULL;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS users_suspension_clock ON users;
CREATE TRIGGER users_suspension_clock
    BEFORE UPDATE OF status ON users
    FOR EACH ROW EXECUTE FUNCTION trg_users_suspension_clock();

-- 23. gün uyarısı: talep anında işaretlenir; gönderilemezse release ile geri alınır.
CREATE OR REPLACE FUNCTION claim_suspended_purge_warnings(p_limit integer DEFAULT 20)
RETURNS TABLE (
    user_id uuid,
    recipient_email text,
    recipient_name text,
    recipient_language text,
    purge_after timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'ADMIN_SERVER_ONLY';
    END IF;
    RETURN QUERY
    WITH due AS (
        SELECT u.id FROM users u
        WHERE u.status IN ('SUSPENDED', 'BANNED') AND COALESCE(u.role, 'user') <> 'admin'
          AND u.suspended_at <= NOW() - INTERVAL '23 days'
          AND u.purge_warned_at IS NULL AND u.data_purged_at IS NULL
          AND EXISTS (SELECT 1 FROM services s WHERE s.user_id = u.id AND s.status <> 'TERMINATED')
        ORDER BY u.suspended_at
        LIMIT greatest(1, least(COALESCE(p_limit, 20), 50))
        FOR UPDATE SKIP LOCKED
    ), marked AS (
        UPDATE users u SET purge_warned_at = NOW() FROM due WHERE u.id = due.id
        RETURNING u.id, u.email, u.name, u.preferred_language, u.signup_country_code, u.country, u.suspended_at
    )
    SELECT m.id, m.email::text, m.name::text,
           COALESCE(
               NULLIF(lower(trim(m.preferred_language)), ''),
               CASE WHEN geo_normalize_country_code(COALESCE(m.signup_country_code, m.country)) = 'TR' THEN 'tr' ELSE 'en' END
           ),
           GREATEST(m.suspended_at + INTERVAL '30 days', NOW() + INTERVAL '7 days')
    FROM marked m;
END;
$$;

CREATE OR REPLACE FUNCTION release_suspended_purge_warning(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ADMIN_SERVER_ONLY'; END IF;
    UPDATE users SET purge_warned_at = NULL WHERE id = p_user_id AND data_purged_at IS NULL;
END;
$$;

-- 30. gün: silinecek hesaplar. Uyarıdan sonra en az 6 gün beklenir (uyarı geç gittiyse silme de kayar).
CREATE OR REPLACE FUNCTION suspended_accounts_due_for_purge(p_limit integer DEFAULT 5)
RETURNS TABLE (user_id uuid, suspended_at timestamptz, purge_warned_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'ADMIN_SERVER_ONLY';
    END IF;
    RETURN QUERY
    SELECT u.id, u.suspended_at, u.purge_warned_at FROM users u
    WHERE u.status IN ('SUSPENDED', 'BANNED') AND COALESCE(u.role, 'user') <> 'admin'
      AND u.suspended_at <= NOW() - INTERVAL '30 days'
      AND u.purge_warned_at <= NOW() - INTERVAL '6 days'
      AND u.data_purged_at IS NULL
    ORDER BY u.suspended_at
    LIMIT greatest(1, least(COALESCE(p_limit, 5), 20));
END;
$$;

-- Silme anında yeniden doğrulama: hesap hâlâ askıda ve süresi dolmuş mu?
CREATE OR REPLACE FUNCTION suspended_account_purge_allowed(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1 FROM users u
        WHERE u.id = p_user_id AND u.status IN ('SUSPENDED', 'BANNED') AND COALESCE(u.role, 'user') <> 'admin'
          AND u.suspended_at <= NOW() - INTERVAL '30 days'
          AND u.purge_warned_at <= NOW() - INTERVAL '6 days'
          AND u.data_purged_at IS NULL
    );
$$;

CREATE OR REPLACE FUNCTION suspended_account_open_services(p_user_id uuid)
RETURNS TABLE (service_id uuid, status text, coolify_project_uuid text)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT s.id, s.status::text, s.coolify_project_uuid::text FROM services s
    WHERE s.user_id = p_user_id AND s.status <> 'TERMINATED'
    ORDER BY s.created_at;
$$;

CREATE OR REPLACE FUNCTION mark_suspended_account_purged(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ADMIN_SERVER_ONLY'; END IF;
    UPDATE users SET data_purged_at = NOW()
    WHERE id = p_user_id AND status IN ('SUSPENDED', 'BANNED') AND data_purged_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM services s WHERE s.user_id = p_user_id AND s.status <> 'TERMINATED');
    RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION claim_suspended_purge_warnings(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION release_suspended_purge_warning(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION suspended_accounts_due_for_purge(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION suspended_account_purge_allowed(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION suspended_account_open_services(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION mark_suspended_account_purged(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_suspended_purge_warnings(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION release_suspended_purge_warning(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION suspended_accounts_due_for_purge(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION suspended_account_purge_allowed(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION suspended_account_open_services(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION mark_suspended_account_purged(uuid) TO hosting_app;
