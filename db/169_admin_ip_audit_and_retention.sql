-- 169 — Güvenlik/denetim: kullanıcı IP geçmişi için admin sorgu fonksiyonları, son olay türü ve saklama temizliği.
-- Tablo (user_ip_history) ve tetikleyiciler 161/164'te vardır; burada yalnız eksikler eklenir.
-- Ham IP yalnız user_ip_history'de tutulur; admin sorguları audit'e route katmanında yazılır (logAdmin).

ALTER TABLE user_ip_history ADD COLUMN IF NOT EXISTS last_source text;

-- Tersine arama (IP -> hesaplar) ve saklama temizliği için dizinler.
CREATE INDEX IF NOT EXISTS user_ip_history_ip_idx ON user_ip_history (ip);
CREATE INDEX IF NOT EXISTS user_ip_history_last_seen_only_idx ON user_ip_history (last_seen_at);

-- Son olay türü (login/session/password_reset) tetikleyicide de güncellensin.
CREATE OR REPLACE FUNCTION trg_sync_user_ip_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    clean_ip text := NULLIF(left(trim(COALESCE(NEW.ip, '')), 80), '');
    ua text := NULL;
    src text := COALESCE(TG_ARGV[0], 'session');
    cached_row ip_geo_cache;
BEGIN
    IF NEW.user_id IS NULL OR clean_ip IS NULL OR clean_ip IN ('unknown', '127.0.0.1', '::1', '0.0.0.0') THEN
        RETURN NEW;
    END IF;

    IF TG_TABLE_NAME IN ('refresh_tokens', 'login_events') THEN
        ua := NULLIF(left(trim(COALESCE(NEW.user_agent, '')), 500), '');
    END IF;

    SELECT * INTO cached_row FROM ip_geo_cache WHERE ip = clean_ip LIMIT 1;

    UPDATE users
    SET signup_ip = COALESCE(NULLIF(signup_ip, ''), clean_ip),
        signup_user_agent = COALESCE(NULLIF(signup_user_agent, ''), ua),
        signup_country_code = COALESCE(NULLIF(signup_country_code, ''), geo_normalize_country_code(cached_row.country_code)),
        signup_country = COALESCE(NULLIF(signup_country, ''), cached_row.country_name),
        signup_region = COALESCE(NULLIF(signup_region, ''), cached_row.region),
        signup_city = COALESCE(NULLIF(signup_city, ''), cached_row.city),
        last_seen_ip = clean_ip,
        last_seen_at = NOW()
    WHERE id = NEW.user_id;

    INSERT INTO user_ip_history (
        user_id, ip, country_code, country_name, region, city, isp,
        first_seen_at, last_seen_at, seen_count, sources, last_user_agent, last_source
    ) VALUES (
        NEW.user_id, clean_ip,
        geo_normalize_country_code(cached_row.country_code),
        cached_row.country_name, cached_row.region, cached_row.city, cached_row.isp,
        COALESCE(NEW.created_at, NOW()), NOW(), 1, ARRAY[src], ua, src
    )
    ON CONFLICT (user_id, ip) DO UPDATE
        SET country_code = COALESCE(user_ip_history.country_code, EXCLUDED.country_code),
            country_name = COALESCE(user_ip_history.country_name, EXCLUDED.country_name),
            region = COALESCE(user_ip_history.region, EXCLUDED.region),
            city = COALESCE(user_ip_history.city, EXCLUDED.city),
            isp = COALESCE(user_ip_history.isp, EXCLUDED.isp),
            last_seen_at = NOW(),
            seen_count = user_ip_history.seen_count + 1,
            sources = (
                SELECT ARRAY_AGG(DISTINCT s ORDER BY s)
                FROM unnest(COALESCE(user_ip_history.sources, ARRAY[]::text[]) || EXCLUDED.sources) s
            ),
            last_user_agent = COALESCE(EXCLUDED.last_user_agent, user_ip_history.last_user_agent),
            last_source = src;

    RETURN NEW;
END;
$$;

-- Bir kullanıcının kullandığı TÜM IP'ler (yalnız aktif admin; sınır 500).
CREATE OR REPLACE FUNCTION admin_user_ip_history(p_admin_id uuid, p_user_id uuid, p_limit integer DEFAULT 200)
RETURNS TABLE (
    ip text, first_seen_at timestamptz, last_seen_at timestamptz, seen_count integer,
    sources text[], last_source text, last_user_agent text,
    country_code text, country_name text, city text, isp text, other_accounts integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF auth_user_role(p_admin_id) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'active administrator required' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
    SELECT h.ip, h.first_seen_at, h.last_seen_at, h.seen_count, h.sources, h.last_source,
           left(h.last_user_agent, 200), h.country_code, h.country_name, h.city, h.isp,
           (SELECT COUNT(*)::integer FROM user_ip_history o WHERE o.ip = h.ip AND o.user_id <> h.user_id)
    FROM user_ip_history h
    WHERE h.user_id = p_user_id
    ORDER BY h.last_seen_at DESC
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 200), 1), 500);
END;
$$;

-- Bir IP'yi kullanan hesaplar (çoklu hesap / proxy-tünel tespiti). Tam eşleşme; sınır 200.
CREATE OR REPLACE FUNCTION admin_ip_accounts(p_admin_id uuid, p_ip text, p_limit integer DEFAULT 100)
RETURNS TABLE (
    user_id uuid, email text, status text, first_seen_at timestamptz, last_seen_at timestamptz,
    seen_count integer, last_source text, user_ip_count integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF auth_user_role(p_admin_id) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'active administrator required' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
    SELECT h.user_id, u.email, u.status, h.first_seen_at, h.last_seen_at, h.seen_count, h.last_source,
           (SELECT COUNT(*)::integer FROM user_ip_history c WHERE c.user_id = h.user_id)
    FROM user_ip_history h
    JOIN users u ON u.id = h.user_id
    WHERE h.ip = left(trim(COALESCE(p_ip, '')), 80)
    ORDER BY h.last_seen_at DESC
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 200);
END;
$$;

-- Saklama: son görülmesi p_retention_days'ten eski satırlar silinir (en az 30 gün). Silinen satır sayısı döner.
CREATE OR REPLACE FUNCTION user_ip_history_prune(p_retention_days integer DEFAULT 365)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    n integer;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;
    DELETE FROM user_ip_history
    WHERE last_seen_at < NOW() - make_interval(days => GREATEST(COALESCE(p_retention_days, 365), 30));
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END;
$$;

REVOKE ALL ON FUNCTION admin_user_ip_history(uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_ip_accounts(uuid, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION user_ip_history_prune(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_user_ip_history(uuid, uuid, integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_ip_accounts(uuid, text, integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION user_ip_history_prune(integer) TO hosting_app;
