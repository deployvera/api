-- 202 — Panel-API eşdeğerliği: TERMINATED hizmet geri açılamaz.
-- Yönetim paneli sonlandırılmış hizmette hiçbir durum düğmesi göstermiyor; API ise doğrudan çağrıda
-- TERMINATED -> ACTIVE geçişine izin veriyordu (cancelled_at dolu kalır, fatura/kaynak havuzu adımı çalışmaz).
-- Satır kilitlenerek okunur; aynı duruma tekrar yazmak (TERMINATED -> TERMINATED) zararsızdır ve kabul edilir.
CREATE OR REPLACE FUNCTION admin_set_service_status(p_service_id uuid, p_status text)
RETURNS services
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    result services;
    current_status text;
BEGIN
    IF p_status NOT IN ('ACTIVE', 'SUSPENDED', 'CANCELLED', 'TERMINATED') THEN
        RAISE EXCEPTION 'geçersiz durum: %', p_status;
    END IF;

    SELECT status INTO current_status FROM services WHERE id = p_service_id FOR UPDATE;
    IF current_status IS NULL THEN
        RAISE EXCEPTION 'hizmet bulunamadı: %', p_service_id;
    END IF;
    IF current_status = 'TERMINATED' AND p_status <> 'TERMINATED' THEN
        RAISE EXCEPTION 'SERVICE_TERMINATED' USING ERRCODE = 'P0001';
    END IF;

    UPDATE services SET
        status = p_status,
        cancelled_at = CASE
            WHEN p_status IN ('CANCELLED', 'TERMINATED') THEN COALESCE(cancelled_at, NOW())
            ELSE cancelled_at
        END,
        updated_at = NOW()
    WHERE id = p_service_id
    RETURNING * INTO result;

    RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION admin_set_service_status(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_set_service_status(uuid, text) TO hosting_app;
