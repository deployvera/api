-- 151 — Veyra "ask" için dahili, kısa ömürlü asistan jetonları.
--
-- host-api, oturumlu kullanıcı Veyra'ya soru sorduğunda o kullanıcıya bağlı,
-- salt okunur ve 30 dakikalık bir `dvra_` jetonu üretir. Bu jeton kullanıcıya
-- gösterilmez: ayarlar listesinde görünmez ve "5 aktif jeton" sınırına
-- sayılmaz (internal = true). Düz metin yine veritabanına YAZILMAZ; yalnız
-- sha256 özeti ve kısa önek tutulur (bkz. 150_assistant_tokens.sql).
--
-- Bu dosya 150'yi DEĞİŞTİRMEZ (uygulanmış migration'ın sağlama toplamı sabit
-- kalır); yalnız ekler. Tamamı idempotenttir.
--
-- Geri almak (owner rolüyle, bu sırayla):
--   1) 150_assistant_tokens.sql içindeki assistant_token_create tanımını yeniden
--      uygulayın (CREATE OR REPLACE; 5 jeton sayımından "AND NOT t.internal" kalkar).
--   2) DELETE FROM assistant_tokens WHERE internal;  -- jeton-dağıtım satırları CASCADE ile düşer
--   3) DROP FUNCTION IF EXISTS assistant_token_create_internal(text, text, integer);
--      DROP FUNCTION IF EXISTS assistant_token_purge_internal();
--   4) DROP INDEX IF EXISTS assistant_tokens_internal_expiry_idx;
--      ALTER TABLE assistant_tokens DROP CONSTRAINT IF EXISTS assistant_tokens_internal_short_readonly;
--      ALTER TABLE assistant_tokens DROP COLUMN IF EXISTS internal;

ALTER TABLE assistant_tokens ADD COLUMN IF NOT EXISTS internal boolean NOT NULL DEFAULT false;

-- Dahili jeton veritabanında da kısa ömürlü ve günlüksüz kalmak zorunda.
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'assistant_tokens_internal_short_readonly') THEN
        ALTER TABLE assistant_tokens ADD CONSTRAINT assistant_tokens_internal_short_readonly
            CHECK (NOT internal OR (allow_logs = false AND expires_at <= created_at + interval '2 hours'));
    END IF;
END $$;

-- Süresi dolmuş dahili jetonların temizliği yalnız bu küçük kümeyi tarar.
CREATE INDEX IF NOT EXISTS assistant_tokens_internal_expiry_idx
    ON assistant_tokens (expires_at) WHERE internal;

-- 150'deki oluşturma işlevi: tek fark, dahili jetonlar "5 etkin jeton" sayımına girmez.
CREATE OR REPLACE FUNCTION assistant_token_create(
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

    SELECT u.role, u.status INTO actor_role, actor_status
    FROM users u WHERE u.id = actor FOR UPDATE;
    IF NOT FOUND OR actor_status <> 'ACTIVE' THEN
        RAISE EXCEPTION 'ASSISTANT_TOKEN_ACCOUNT_INACTIVE' USING ERRCODE = '42501';
    END IF;
    IF actor_role = 'admin' THEN
        RAISE EXCEPTION 'ASSISTANT_TOKEN_ADMIN_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    IF (SELECT count(*) FROM assistant_tokens t
        WHERE t.user_id = actor AND NOT t.internal
          AND t.revoked_at IS NULL AND t.expires_at > now()) >= 5 THEN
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

-- Dahili jeton: kullanıcının O ANKİ dağıtımlarına (en yeni 50) bağlı, günlüksüz, en çok 60 dk.
-- Kimlik app.user_id'den gelir (sunucu kurar); istemci kimliği buraya hiç girmez.
CREATE OR REPLACE FUNCTION assistant_token_create_internal(
    p_token_hash text,
    p_token_prefix text,
    p_ttl_minutes integer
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
    IF p_ttl_minutes IS NULL OR p_ttl_minutes < 1 OR p_ttl_minutes > 60 THEN
        RAISE EXCEPTION 'ASSISTANT_TOKEN_EXPIRY_INVALID' USING ERRCODE = '22023';
    END IF;

    SELECT u.role, u.status INTO actor_role, actor_status
    FROM users u WHERE u.id = actor FOR UPDATE;
    IF NOT FOUND OR actor_status <> 'ACTIVE' THEN
        RAISE EXCEPTION 'ASSISTANT_TOKEN_ACCOUNT_INACTIVE' USING ERRCODE = '42501';
    END IF;
    IF actor_role = 'admin' THEN
        RAISE EXCEPTION 'ASSISTANT_TOKEN_ADMIN_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    new_created := now();
    new_expires := new_created + make_interval(mins => p_ttl_minutes);
    INSERT INTO assistant_tokens AS t (user_id, name, token_hash, token_prefix, created_at, expires_at, allow_logs, internal)
    VALUES (actor, 'veyra-internal', p_token_hash, p_token_prefix, new_created, new_expires, false, true)
    RETURNING t.id INTO new_id;
    INSERT INTO assistant_token_deployments (token_id, deployment_id)
    SELECT new_id, d.id FROM deployments d
    WHERE d.user_id = actor
    ORDER BY d.created_at DESC
    LIMIT 50;

    -- Çok kopyalı API veya önbellek kaçırmaları etkin dahili jetonları çoğaltmasın:
    -- hesap başına en yeni 10 kalır, eskileri iptal edilir.
    UPDATE assistant_tokens o SET revoked_at = now()
    WHERE o.user_id = actor AND o.internal AND o.revoked_at IS NULL
      AND o.id NOT IN (
          SELECT k.id FROM assistant_tokens k
          WHERE k.user_id = actor AND k.internal AND k.revoked_at IS NULL
          ORDER BY k.created_at DESC LIMIT 10
      );

    RETURN QUERY SELECT new_id, new_created, new_expires;
END;
$$;

-- Temizlik: süresi bir saatten fazla önce dolmuş DAHİLİ jetonları siler (kullanıcının
-- kendi oluşturduğu jetonlara dokunmaz). Bir turda en çok 1000 satır; kaç satır silindiğini döndürür.
CREATE OR REPLACE FUNCTION assistant_token_purge_internal()
RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
    WITH gone AS (
        DELETE FROM assistant_tokens
        WHERE id IN (
            SELECT t.id FROM assistant_tokens t
            WHERE t.internal AND t.expires_at < now() - interval '1 hour'
            ORDER BY t.expires_at LIMIT 1000
        )
        RETURNING 1
    )
    SELECT count(*)::integer FROM gone;
$$;

REVOKE ALL ON FUNCTION assistant_token_create_internal(text, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION assistant_token_purge_internal() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION assistant_token_create_internal(text, text, integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION assistant_token_purge_internal() TO hosting_app;
