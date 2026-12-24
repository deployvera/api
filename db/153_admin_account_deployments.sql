-- 153 — Askıya alma/ban: hesapla ilişkili TÜM çalışan dağıtımları RLS'ten bağımsız listele.
--
-- Denetim: suspension/collaborator-projects-not-stopped. Hizmeti paylaşılan bir hesapta
-- collaborator'ın projesi (deployments.user_id != services.user_id) iki yönde kaçıyordu:
-- sahibin hizmeti SUSPENDED olunca service_collaborator_allowed kapanır ve durdurma sorgusu
-- collaborator satırlarını göremez; collaborator ban edilince de sahip olmadığı hizmetteki projesi aranmazdı.
--
-- Bu fonksiyon yalnız okur: hedef hesabın kendi dağıtımları (hangi hizmette olursa olsun) ile hedef hesabın
-- sahibi olduğu hizmetlerdeki dağıtımlar; zaten STOPPED/FAILED olanlar dönmez (idempotent).
-- Yalnız sunucu bağlamından (kullanıcı kimliği ayarlanmamış) çağrılabilir.
--
-- Geri almak: DROP FUNCTION IF EXISTS admin_list_account_deployments(uuid);

CREATE OR REPLACE FUNCTION admin_list_account_deployments(p_user_id uuid)
RETURNS TABLE (id uuid, user_id uuid, service_id uuid)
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
    SELECT d.id, d.user_id, d.service_id
    FROM deployments d
    WHERE d.status NOT IN ('STOPPED', 'FAILED')
      AND (d.user_id = p_user_id
           OR d.service_id IN (SELECT s.id FROM services s WHERE s.user_id = p_user_id));
END;
$$;

REVOKE ALL ON FUNCTION admin_list_account_deployments(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_list_account_deployments(uuid) TO hosting_app;
