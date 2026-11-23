-- 197 — Veyra için tüm projeleri OKUYAN, salt okunur platform (yönetici) jetonu.
--
-- Mevcut asistan jetonu (150/151) bir müşteri hesabına ve açık bir dağıtım listesine bağlıdır ve
-- yönetici hesaplarını reddeder. Bu migration yalnız şunu ekler:
--   * assistant_tokens.scope: 'user' (varsayılan, eski davranış) | 'platform'
--   * assistant_token_create_platform(): YALNIZ etkin bir yönetici çağırabilir; jeton hiçbir
--     dağıtım listesi taşımaz, günlük okuma yetkisi yoktur, en çok 90 gün yaşar, yönetici başına
--     en çok 3 etkin platform jetonu olabilir. Düz metin saklanmaz (yalnız sha256 özeti + önek).
--   * assistant_platform_projects(): yalnız yönetici bağlamında tüm dağıtımların (veya birinin)
--     proje alanlarını JSON olarak döner; sır/ortam değeri DÖNMEZ.
--   * assistant_token_authenticate(): sonuca `scope` sütunu eklenir.
-- Jeton /api/assistant/v1 altındaki yalnız GET uçlarında geçerlidir (assistant-api.js); yazma yoktur.
-- İptal: assistant_token_revoke() (jetonu oluşturan yönetici) — 150'deki mevcut işlev.
--
-- Geri almak (owner rolüyle, bu sırayla):
--   1) UPDATE assistant_tokens SET revoked_at = now() WHERE scope = 'platform' AND revoked_at IS NULL;
--   2) DROP FUNCTION IF EXISTS assistant_token_create_platform(text, text, text, integer);
--      DROP FUNCTION IF EXISTS assistant_platform_projects(uuid);
--   3) assistant_token_authenticate'i 150'deki tanımla yeniden oluşturun (DROP + CREATE; scope sütunu olmadan).
--   4) ALTER TABLE assistant_tokens DROP CONSTRAINT IF EXISTS assistant_tokens_platform_readonly;
--      ALTER TABLE assistant_tokens DROP COLUMN IF EXISTS scope;

BEGIN;

ALTER TABLE assistant_tokens ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'user';

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'assistant_tokens_scope_check') THEN
        ALTER TABLE assistant_tokens ADD CONSTRAINT assistant_tokens_scope_check CHECK (scope IN ('user', 'platform'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'assistant_tokens_platform_readonly') THEN
        ALTER TABLE assistant_tokens ADD CONSTRAINT assistant_tokens_platform_readonly
            CHECK (scope <> 'platform' OR (allow_logs = false AND NOT internal));
    END IF;
END $$;

-- Yeni sütunlu doğrulama araması (dönüş tipi değiştiği için DROP + CREATE; eski API kodu ek sütunu yok sayar).
DROP FUNCTION IF EXISTS assistant_token_authenticate(text);
CREATE FUNCTION assistant_token_authenticate(p_token_hash text)
RETURNS TABLE (
    token_id uuid,
    user_id uuid,
    expires_at timestamptz,
    revoked_at timestamptz,
    last_used_at timestamptz,
    user_status text,
    user_role text,
    allow_logs boolean,
    deployment_ids uuid[],
    scope text
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
    SELECT t.id, t.user_id, t.expires_at, t.revoked_at, t.last_used_at,
           u.status::text, u.role::text, t.allow_logs,
           COALESCE(ARRAY(SELECT d.deployment_id FROM assistant_token_deployments d
                          WHERE d.token_id = t.id), ARRAY[]::uuid[]),
           t.scope
    FROM assistant_tokens t JOIN users u ON u.id = t.user_id
    WHERE t.token_hash = p_token_hash;
$$;
REVOKE ALL ON FUNCTION assistant_token_authenticate(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION assistant_token_authenticate(text) TO hosting_app;

-- Platform jetonu oluşturma: yalnız etkin yönetici. Kimlik app.user_id'den gelir (sunucu kurar).
CREATE OR REPLACE FUNCTION assistant_token_create_platform(
    p_name text,
    p_token_hash text,
    p_token_prefix text,
    p_expires_in_days integer
)
RETURNS TABLE (out_id uuid, out_created_at timestamptz, out_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
    actor uuid := app_current_user_id();
    actor_role text;
    actor_status text;
    new_id uuid;
    new_created timestamptz;
    new_expires timestamptz;
BEGIN
    IF actor IS NULL THEN
        RAISE EXCEPTION 'ASSISTANT_TOKEN_UNAUTHORIZED' USING ERRCODE = '42501';
    END IF;
    IF p_expires_in_days IS NULL OR p_expires_in_days < 1 OR p_expires_in_days > 90 THEN
        RAISE EXCEPTION 'ASSISTANT_TOKEN_EXPIRY_INVALID' USING ERRCODE = '22023';
    END IF;

    SELECT u.role, u.status INTO actor_role, actor_status
    FROM users u WHERE u.id = actor FOR UPDATE;
    IF NOT FOUND OR actor_status <> 'ACTIVE' THEN
        RAISE EXCEPTION 'ASSISTANT_TOKEN_ACCOUNT_INACTIVE' USING ERRCODE = '42501';
    END IF;
    IF actor_role <> 'admin' THEN
        RAISE EXCEPTION 'ASSISTANT_TOKEN_ADMIN_REQUIRED' USING ERRCODE = '42501';
    END IF;

    IF (SELECT count(*) FROM assistant_tokens t
        WHERE t.user_id = actor AND t.scope = 'platform'
          AND t.revoked_at IS NULL AND t.expires_at > now()) >= 3 THEN
        RAISE EXCEPTION 'ASSISTANT_TOKEN_LIMIT' USING ERRCODE = '53400';
    END IF;

    new_created := now();
    new_expires := new_created + make_interval(days => p_expires_in_days);
    INSERT INTO assistant_tokens AS t (user_id, name, token_hash, token_prefix, created_at, expires_at, allow_logs, scope)
    VALUES (actor, p_name, p_token_hash, p_token_prefix, new_created, new_expires, false, 'platform')
    RETURNING t.id INTO new_id;

    RETURN QUERY SELECT new_id, new_created, new_expires;
END;
$$;

-- Platform okuması: yalnız yönetici bağlamında; alan listesi açıktır (sır, repo kimlik bilgisi, ortam değeri YOK).
-- p_deployment_id verilirse yalnız o dağıtım; verilmezse en yeni 1000 dağıtım. Dönüş: json dizisi.
CREATE OR REPLACE FUNCTION assistant_platform_projects(p_deployment_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
    actor uuid := app_current_user_id();
    result jsonb;
BEGIN
    IF actor IS NULL OR COALESCE(auth_user_role(actor) = 'admin', false) IS NOT TRUE THEN
        RAISE EXCEPTION 'ASSISTANT_TOKEN_ADMIN_REQUIRED' USING ERRCODE = '42501';
    END IF;

    SELECT COALESCE(jsonb_agg(row_to_json_obj.j ORDER BY row_to_json_obj.created_at DESC), '[]'::jsonb) INTO result
    FROM (
        SELECT d.created_at, jsonb_build_object(
            'id', d.id, 'user_id', d.user_id, 'name', d.name, 'status', d.status,
            'build_pack', d.build_pack, 'domain', d.domain, 'custom_domain', d.custom_domain,
            'repo_url', d.repo_url, 'branch', d.branch, 'source_provider', d.source_provider,
            'coolify_resource_kind', d.coolify_resource_kind, 'coolify_app_uuid', d.coolify_app_uuid,
            'last_deployed_at', d.last_deployed_at, 'updated_at', d.updated_at,
            'plan_id', s.plan_id, 'plan_name', p.name, 'cpu_limit', s.cpu_limit,
            'memory_mb', s.memory_mb, 'disk_gb', s.disk_gb, 'app_quota', s.app_quota
        ) AS j
        FROM deployments d
        JOIN services s ON s.id = d.service_id
        JOIN plans p ON p.id = s.plan_id
        WHERE p_deployment_id IS NULL OR d.id = p_deployment_id
        ORDER BY d.created_at DESC
        LIMIT CASE WHEN p_deployment_id IS NULL THEN 1000 ELSE 1 END
    ) row_to_json_obj;
    RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION assistant_token_create_platform(text, text, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION assistant_platform_projects(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION assistant_token_create_platform(text, text, text, integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION assistant_platform_projects(uuid) TO hosting_app;

COMMIT;
