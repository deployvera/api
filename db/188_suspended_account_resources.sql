-- Askıdaki/engellenmiş hesapların TÜM Coolify kaynakları (uygulama, Compose servisi, yönetilen veritabanı).
-- Askıya alma anında yalnız ACTIVE hizmetler ve kayıtta "çalışıyor" görünen kaynaklar durduruluyordu; zaten
-- askıdaki hizmetin veritabanı ya da kaydı STOPPED/FAILED olup konteyneri çalışan (yeniden başlayan) kaynak
-- atlanıyordu. src/lib/suspended-resource-sweeper.js bu listeyi Coolify'daki gerçek durumla karşılaştırıp
-- çalışanı durdurur (askıya alma anında + periyodik). Kayıtlı durumdan bağımsızdır; yönetici hesapları hariç.
-- Yalnız sunucu bağlamından (kullanıcı kimliği ayarlanmamış) çağrılabilir. p_user_id NULL = tüm askıdaki hesaplar.
CREATE OR REPLACE FUNCTION suspended_account_resources(p_user_id uuid DEFAULT NULL)
RETURNS TABLE (
    account_id uuid,
    owner_id uuid,
    resource_kind text,
    resource_id uuid,
    coolify_uuid text,
    recorded_status text
)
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
    WITH accounts AS (
        SELECT u.id FROM users u
        WHERE u.status IN ('SUSPENDED', 'BANNED')
          AND COALESCE(u.role, 'user') <> 'admin'
          AND (p_user_id IS NULL OR u.id = p_user_id)
    )
    SELECT a.id, d.user_id, UPPER(COALESCE(d.coolify_resource_kind, 'APPLICATION'))::text, d.id, d.coolify_app_uuid::text, d.status::text
    FROM accounts a
    JOIN deployments d
      ON d.user_id = a.id
      OR d.service_id IN (SELECT s.id FROM services s WHERE s.user_id = a.id)
    WHERE d.coolify_app_uuid IS NOT NULL
    UNION
    SELECT a.id, s.user_id, 'DATABASE'::text, m.id, m.coolify_uuid::text, m.status::text
    FROM accounts a
    JOIN services s ON s.user_id = a.id
    JOIN managed_databases m ON m.service_id = s.id
    WHERE m.coolify_uuid IS NOT NULL;
END;
$$;

REVOKE ALL ON FUNCTION suspended_account_resources(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION suspended_account_resources(uuid) TO hosting_app;
