-- 194 — Askıdaki hesap silmesinde itiraz: "1 hafta içinde cevap yoksa silinir".
-- db/193 uyarıdan 6+ gün sonra siliyordu; uyarıya yanıt veren ya da destek talebi açan kullanıcı için
-- silmeyi durduran bir yol yoktu. Şimdi silme şu durumlarda yapılmaz:
--   - kullanıcı uyarıdan SONRA destek talebi açtıysa (otomatik itiraz),
--   - yönetici bu askı döneminde bekletme koyduysa (e-postayla yanıt veren kullanıcı için):
--       SELECT set_suspended_purge_hold('<user_id>', true, 'EMAIL_REPLY');   -- kaldırmak: false
-- Bekletme yalnız verildiği askı dönemi için geçerlidir (purge_hold_at >= suspended_at); hesap açılıp
-- yeniden askıya alınırsa eski bekletme kendiliğinden etkisiz kalır.
-- Aşağıdaki iki fonksiyon canlıdaki db/193 tanımından alındı; yalnız iki koşul eklendi.
-- Geri almak: db/193'teki iki fonksiyon tanımını yeniden uygulayın; DROP FUNCTION set_suspended_purge_hold(uuid, boolean, text);
--   ALTER TABLE users DROP COLUMN purge_hold_at, DROP COLUMN purge_hold_reason;

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS purge_hold_at timestamptz,
    ADD COLUMN IF NOT EXISTS purge_hold_reason text;

CREATE OR REPLACE FUNCTION suspended_accounts_due_for_purge(p_limit integer DEFAULT 5)
 RETURNS TABLE(user_id uuid, suspended_at timestamp with time zone, purge_warned_at timestamp with time zone)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
      AND NOT (u.purge_hold_at IS NOT NULL AND u.purge_hold_at >= u.suspended_at)
      AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.user_id = u.id AND t.created_at >= u.purge_warned_at)
    ORDER BY u.suspended_at
    LIMIT greatest(1, least(COALESCE(p_limit, 5), 20));
END;
$function$;

CREATE OR REPLACE FUNCTION suspended_account_purge_allowed(p_user_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
    SELECT EXISTS (
        SELECT 1 FROM users u
        WHERE u.id = p_user_id AND u.status IN ('SUSPENDED', 'BANNED') AND COALESCE(u.role, 'user') <> 'admin'
          AND u.suspended_at <= NOW() - INTERVAL '30 days'
          AND u.purge_warned_at <= NOW() - INTERVAL '6 days'
          AND u.data_purged_at IS NULL
          AND NOT (u.purge_hold_at IS NOT NULL AND u.purge_hold_at >= u.suspended_at)
          AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.user_id = u.id AND t.created_at >= u.purge_warned_at)
    );
$function$;

-- Yönetici bekletmesi (e-postayla itiraz, elle inceleme). Yalnız sunucu.
CREATE OR REPLACE FUNCTION set_suspended_purge_hold(p_user_id uuid, p_hold boolean, p_reason text DEFAULT 'ADMIN')
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'ADMIN_SERVER_ONLY';
    END IF;
    UPDATE users
    SET purge_hold_at = CASE WHEN p_hold THEN NOW() ELSE NULL END,
        purge_hold_reason = CASE WHEN p_hold THEN left(COALESCE(p_reason, 'ADMIN'), 80) ELSE NULL END,
        updated_at = NOW()
    WHERE id = p_user_id;
    RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION set_suspended_purge_hold(uuid, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION set_suspended_purge_hold(uuid, boolean, text) TO hosting_app;
