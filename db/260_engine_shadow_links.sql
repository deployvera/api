-- 260 — Gölge derleme: DeployVera dağıtımı -> motor (engine) gölge iş yükü bağı.
-- Need: Coolify derlemesi bitince aynı commit'i kendi motorumuzda yalnız derleyip (yayınlamadan) karşılaştırıyoruz; her Coolify derlemesi için en fazla bir kez gönderilmeli.
-- Design: sunucuya özel tablo (RLS açık, hosting_app'e doğrudan yetki yok); erişim yalnız ADMIN_SERVER_ONLY SECURITY DEFINER işlevleriyle (engine_owner_lookup ile aynı kapı).
--   engine_shadow_claim: derlemeyi atomik "talep eder" (gönder-ya-da-geç; tekrar deneme yok) ve bilinen engine iş yükü kimliği ile kaynak anahtarını döner.
--   engine_shadow_record: iş yükü kimliğini, kaynak anahtarını ve son sonucu yazar. Müşteri sırrı ya da belirteç hiçbir sütunda tutulmaz.
-- Geri almak: DROP FUNCTION engine_shadow_record(uuid, text, text, text); DROP FUNCTION engine_shadow_claim(uuid, text); DROP TABLE engine_shadow_links;
CREATE TABLE engine_shadow_links (
    deployment_id               uuid PRIMARY KEY REFERENCES deployments(id) ON DELETE CASCADE,
    engine_workload_id          text,
    source_key                  text,
    last_coolify_deployment_uuid text,
    last_sent_at                timestamptz,
    last_result                 text,
    CONSTRAINT engine_shadow_links_result_len CHECK (char_length(last_result) <= 80)
);
ALTER TABLE engine_shadow_links ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON engine_shadow_links FROM PUBLIC, hosting_app;

CREATE FUNCTION engine_shadow_claim(p_deployment uuid, p_build text)
RETURNS TABLE (claimed boolean, engine_workload_id text, source_key text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    prev text;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'ADMIN_SERVER_ONLY';
    END IF;
    IF p_build IS NULL OR p_build !~ '^[A-Za-z0-9_-]{6,100}$' THEN
        RAISE EXCEPTION 'INVALID_BUILD';
    END IF;
    INSERT INTO engine_shadow_links (deployment_id) VALUES (p_deployment) ON CONFLICT DO NOTHING;
    SELECT l.last_coolify_deployment_uuid INTO prev FROM engine_shadow_links l WHERE l.deployment_id = p_deployment FOR UPDATE;
    IF prev IS DISTINCT FROM p_build THEN
        UPDATE engine_shadow_links l SET last_coolify_deployment_uuid = p_build, last_sent_at = now(), last_result = 'claimed'
        WHERE l.deployment_id = p_deployment;
    END IF;
    RETURN QUERY SELECT prev IS DISTINCT FROM p_build, l.engine_workload_id, l.source_key
    FROM engine_shadow_links l WHERE l.deployment_id = p_deployment;
END;
$$;

CREATE FUNCTION engine_shadow_record(p_deployment uuid, p_workload text, p_source_key text, p_result text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'ADMIN_SERVER_ONLY';
    END IF;
    UPDATE engine_shadow_links l
    SET engine_workload_id = COALESCE(p_workload, l.engine_workload_id),
        source_key = COALESCE(p_source_key, l.source_key),
        last_result = left(p_result, 80)
    WHERE l.deployment_id = p_deployment;
END;
$$;

REVOKE ALL ON FUNCTION engine_shadow_claim(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine_shadow_record(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine_shadow_claim(uuid, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION engine_shadow_record(uuid, text, text, text) TO hosting_app;
