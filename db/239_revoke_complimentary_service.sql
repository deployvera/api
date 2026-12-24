-- 239 — Hediye (ücretsiz) hizmetin yönetici tarafından geri alınması.
-- Yalnız hediye sayılan hizmeti (is_complimentary_grant ya da fiyatı 0 olan deneme dışı ücretli plan) askıya alır;
-- ödeme yapan müşterinin hizmetine bu yoldan dokunulamaz. Askı geri alınabilir (admin_set_service_status ile ACTIVE).
-- Geri alma: DROP FUNCTION admin_revoke_complimentary_service(uuid, uuid);

CREATE OR REPLACE FUNCTION admin_revoke_complimentary_service(p_admin_id uuid, p_service_id uuid)
RETURNS services
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    target services;
    result services;
BEGIN
    IF lower(COALESCE((SELECT role FROM users WHERE id = p_admin_id), '')) <> 'admin' THEN
        RAISE EXCEPTION 'ADMIN_REQUIRED';
    END IF;

    SELECT * INTO target FROM services WHERE id = p_service_id FOR UPDATE;
    IF target.id IS NULL THEN
        RAISE EXCEPTION 'SERVICE_NOT_FOUND';
    END IF;
    IF target.status = 'TERMINATED' THEN
        RAISE EXCEPTION 'SERVICE_TERMINATED';
    END IF;
    IF NOT (
        target.is_complimentary_grant
        OR (target.unit_price = 0 AND target.plan_id <> 'container-free' AND NOT target.is_trial)
    ) THEN
        RAISE EXCEPTION 'NOT_COMPLIMENTARY';
    END IF;

    SELECT * INTO result FROM admin_set_service_status(p_service_id, 'SUSPENDED');
    RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION admin_revoke_complimentary_service(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_revoke_complimentary_service(uuid, uuid) TO hosting_app;
