-- 150 — Veyra asistan jetonları (salt okunur, hesaba ve dağıtım listesine bağlı).
--
-- Jetonun düz metni (dvra_...) veritabanına HİÇ yazılmaz: yalnız sha256 özeti
-- ve ekranda tanımak için kısa bir önek tutulur. Jeton yalnız
-- /api/assistant/v1 altındaki GET uçlarında geçerlidir; oturum JWT'sinin yerine
-- geçemez (bkz. src/lib/assistant-tokens.js).
--
-- Yazma yolları (oluşturma, iptal, son kullanım zamanı, kimlik doğrulama
-- araması) uygulama rolüne doğrudan tablo yetkisi vermek yerine dar
-- SECURITY DEFINER fonksiyonlarından geçer: sahiplik, en çok 5 etkin jeton,
-- yönetici hesabı yasağı ve süre sınırı tek işlemde ve veritabanında zorlanır.

CREATE TABLE assistant_tokens (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
    token_hash   text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    token_prefix text NOT NULL CHECK (char_length(token_prefix) BETWEEN 8 AND 16),
    created_at   timestamptz NOT NULL DEFAULT now(),
    expires_at   timestamptz NOT NULL,
    last_used_at timestamptz,
    revoked_at   timestamptz,
    -- Günlük (log) okuma ayrı bir yetkidir; oturum API'sinde yeniden doğrulama ister,
    -- bu yüzden jeton oluşturulurken (yeniden doğrulama altında) açıkça seçilir.
    allow_logs   boolean NOT NULL DEFAULT false,
    CONSTRAINT assistant_tokens_expiry_window
        CHECK (expires_at > created_at AND expires_at <= created_at + interval '90 days')
);

CREATE INDEX assistant_tokens_user_idx ON assistant_tokens (user_id, created_at DESC);

-- Jetonun görebileceği dağıtımların açık listesi. Dağıtım silinirse satır da düşer.
CREATE TABLE assistant_token_deployments (
    token_id      uuid NOT NULL REFERENCES assistant_tokens(id) ON DELETE CASCADE,
    deployment_id uuid NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
    PRIMARY KEY (token_id, deployment_id)
);

CREATE INDEX assistant_token_deployments_deployment_idx ON assistant_token_deployments (deployment_id);

ALTER TABLE assistant_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE assistant_token_deployments ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON assistant_tokens, assistant_token_deployments FROM PUBLIC, hosting_app;
GRANT SELECT ON assistant_tokens, assistant_token_deployments TO hosting_app;

-- Sahip yalnız kendi jetonlarını listeler. token_hash sütununu API yanıtına
-- hiçbir sorgu seçmez; yine de satır sahipliği RLS ile sınırlıdır.
CREATE POLICY assistant_tokens_owner_read ON assistant_tokens
    FOR SELECT TO hosting_app USING (user_id = app_current_user_id());

CREATE POLICY assistant_token_deployments_owner_read ON assistant_token_deployments
    FOR SELECT TO hosting_app USING (EXISTS (
        SELECT 1 FROM assistant_tokens t
        WHERE t.id = assistant_token_deployments.token_id
          AND t.user_id = app_current_user_id()
    ));

-- Oluşturma: app.user_id sunucu tarafından kurulmuş kimliktir; istemci id'si
-- buraya hiç girmez. Hata kodları MESSAGE olarak döner, uygulama eşler.
CREATE FUNCTION assistant_token_create(
    p_name text,
    p_token_hash text,
    p_token_prefix text,
    p_expires_in_days integer,
    p_deployment_ids uuid[],
    p_allow_logs boolean DEFAULT false
)
RETURNS TABLE (out_id uuid, out_created_at timestamptz, out_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
    actor uuid := app_current_user_id();
    actor_role text;
    actor_status text;
    wanted uuid[];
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

    -- Aynı hesabın eşzamanlı oluşturmaları sıraya girer; 5 jeton sınırı aşılamaz.
    SELECT u.role, u.status INTO actor_role, actor_status
    FROM users u WHERE u.id = actor FOR UPDATE;
    IF NOT FOUND OR actor_status <> 'ACTIVE' THEN
        RAISE EXCEPTION 'ASSISTANT_TOKEN_ACCOUNT_INACTIVE' USING ERRCODE = '42501';
    END IF;
    IF actor_role = 'admin' THEN
        RAISE EXCEPTION 'ASSISTANT_TOKEN_ADMIN_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    IF (SELECT count(*) FROM assistant_tokens t
        WHERE t.user_id = actor AND t.revoked_at IS NULL AND t.expires_at > now()) >= 5 THEN
        RAISE EXCEPTION 'ASSISTANT_TOKEN_LIMIT' USING ERRCODE = '53400';
    END IF;

    SELECT array_agg(DISTINCT x) INTO wanted FROM unnest(p_deployment_ids) AS x;
    IF wanted IS NULL OR cardinality(wanted) > 20 OR (
        SELECT count(*) FROM deployments d WHERE d.id = ANY(wanted) AND d.user_id = actor
    ) <> cardinality(wanted) THEN
        RAISE EXCEPTION 'ASSISTANT_TOKEN_DEPLOYMENT_INVALID' USING ERRCODE = '22023';
    END IF;

    new_created := now();
    new_expires := new_created + make_interval(days => p_expires_in_days);
    INSERT INTO assistant_tokens AS t (user_id, name, token_hash, token_prefix, created_at, expires_at, allow_logs)
    VALUES (actor, p_name, p_token_hash, p_token_prefix, new_created, new_expires, COALESCE(p_allow_logs, false))
    RETURNING t.id INTO new_id;
    INSERT INTO assistant_token_deployments (token_id, deployment_id)
    SELECT new_id, x FROM unnest(wanted) AS x;

    RETURN QUERY SELECT new_id, new_created, new_expires;
END;
$$;

-- İptal: yalnız çağıranın kendi, henüz iptal edilmemiş jetonu. Bulunamazsa false.
CREATE FUNCTION assistant_token_revoke(p_token_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
    actor uuid := app_current_user_id();
BEGIN
    IF actor IS NULL THEN
        RETURN false;
    END IF;
    UPDATE assistant_tokens t SET revoked_at = now()
    WHERE t.id = p_token_id AND t.user_id = actor AND t.revoked_at IS NULL;
    RETURN FOUND;
END;
$$;

-- Kimlik doğrulama araması: istek henüz bir kullanıcı bağlamı taşımadığı için
-- özet üzerinden tek satır döner. Karar (süre/iptal/hesap durumu) uygulamada
-- verilir; düz metin jeton buraya hiç gelmez, yalnız sha256 özeti gelir.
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
    deployment_ids uuid[]
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
    SELECT t.id, t.user_id, t.expires_at, t.revoked_at, t.last_used_at,
           u.status::text, u.role::text, t.allow_logs,
           COALESCE(ARRAY(SELECT d.deployment_id FROM assistant_token_deployments d
                          WHERE d.token_id = t.id), ARRAY[]::uuid[])
    FROM assistant_tokens t JOIN users u ON u.id = t.user_id
    WHERE t.token_hash = p_token_hash;
$$;

-- Son kullanım zamanı en çok dakikada bir yazılır (sıcak yolda yazma yükü yok).
CREATE FUNCTION assistant_token_touch(p_token_id uuid)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
    UPDATE assistant_tokens SET last_used_at = now()
    WHERE id = p_token_id AND revoked_at IS NULL
      AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute');
$$;

REVOKE ALL ON FUNCTION assistant_token_create(text, text, text, integer, uuid[], boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION assistant_token_revoke(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION assistant_token_authenticate(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION assistant_token_touch(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION assistant_token_create(text, text, text, integer, uuid[], boolean) TO hosting_app;
GRANT EXECUTE ON FUNCTION assistant_token_revoke(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION assistant_token_authenticate(text) TO hosting_app;
GRANT EXECUTE ON FUNCTION assistant_token_touch(uuid) TO hosting_app;
