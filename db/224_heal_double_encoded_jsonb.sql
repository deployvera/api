-- 224 — Çift kodlanmış jsonb değerlerini onarır.
-- Neden: postgres.js'te ${JSON.stringify(x)}::jsonb parametresi bir kez daha serileştiriliyordu; sütunda nesne yerine
-- JSON metni (jsonb_typeof = 'string') duruyordu. Yazıcılar ::text::jsonb'ye çevrildi (bu sürümle birlikte); burası eski satırları düzeltir.
-- Yalnızca içi '{' ya da '[' ile başlayan ve geçerli JSON olan metinler açılır; gerçek metin değerlere dokunulmaz. Idempotent.
-- Geri alma gerekmez: açılan değer, uygulamanın zaten beklediği biçimdir.

CREATE OR REPLACE FUNCTION pg_temp.heal_jsonb(p_table text, p_column text) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE n bigint;
BEGIN
    EXECUTE format(
        'UPDATE %1$I SET %2$I = (%2$I #>> ''{}'')::jsonb
         WHERE jsonb_typeof(%2$I) = ''string'' AND left(%2$I #>> ''{}'', 1) IN (''{'', ''['')',
        p_table, p_column);
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END $$;

SELECT pg_temp.heal_jsonb('admin_audit', 'detail');
SELECT pg_temp.heal_jsonb('idempotency_requests', 'response_body');
SELECT pg_temp.heal_jsonb('abuse_signal_events', 'evidence');
SELECT pg_temp.heal_jsonb('deployments', 'latest_build');
SELECT pg_temp.heal_jsonb('deployments', 'resource_move_dependencies');
