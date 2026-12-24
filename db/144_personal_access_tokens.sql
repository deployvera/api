-- Kişisel erişim anahtarları (PAT) — ajan erişimi (AGENT_TOKENS_ENABLED=true ile açılır).
-- Anahtar yalnız oluşturulurken bir kez gösterilir; burada sha256 özeti tutulur.
-- Sözleşme: PROJECT_MAP.md "Personal access tokens".

CREATE TABLE IF NOT EXISTS personal_access_tokens (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name          text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
    token_prefix  text NOT NULL CHECK (char_length(token_prefix) = 12),
    token_hash    text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    scopes        text[] NOT NULL CHECK (
        scopes <@ ARRAY['read', 'deploy', 'env']::text[] AND 'read' = ANY (scopes)
    ),
    created_at    timestamptz NOT NULL DEFAULT now(),
    expires_at    timestamptz NOT NULL,
    last_used_at  timestamptz,
    revoked_at    timestamptz
);

CREATE INDEX IF NOT EXISTS personal_access_tokens_user_idx
    ON personal_access_tokens (user_id) WHERE revoked_at IS NULL;

ALTER TABLE personal_access_tokens ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS personal_access_tokens_own ON personal_access_tokens;
CREATE POLICY personal_access_tokens_own ON personal_access_tokens
    FOR ALL TO hosting_app
    USING (user_id = app_current_user_id())
    WITH CHECK (user_id = app_current_user_id());

-- Uygulama rolü yalnız kendi satırlarını okur/ekler; tek güncelleyebildiği alan iptal damgasıdır.
REVOKE ALL ON personal_access_tokens FROM PUBLIC, hosting_app;
GRANT SELECT, INSERT ON personal_access_tokens TO hosting_app;
GRANT UPDATE (revoked_at) ON personal_access_tokens TO hosting_app;

-- Kimlik doğrulama sırasında kullanıcı henüz bilinmediği için RLS dışından arama
-- gerekir. Fonksiyon yalnız GEÇERLİ (iptal edilmemiş, süresi dolmamış, ACTIVE
-- kullanıcıya ait) bir satır döndürür; yoksa boş küme. Hash 256 bit olduğundan
-- tahmin edilemez.
CREATE OR REPLACE FUNCTION pat_authenticate(p_hash text)
RETURNS TABLE (id uuid, user_id uuid, email text, scopes text[], token_prefix text, last_used_at timestamptz)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
    SELECT t.id, t.user_id, u.email::text, t.scopes, t.token_prefix, t.last_used_at
    FROM personal_access_tokens t
    JOIN users u ON u.id = t.user_id
    WHERE t.token_hash = p_hash
      AND t.revoked_at IS NULL
      AND t.expires_at > now()
      AND u.status = 'ACTIVE'
      -- Yönetici hesabın anahtarı yalnız hesapta MFA etkinken çalışır; MFA sonradan
      -- kapatılırsa (veya hesap sonradan admin olup MFA'sı yoksa) anahtar reddedilir.
      AND (
        lower(coalesce(u.role, '')) <> 'admin'
        OR EXISTS (SELECT 1 FROM user_mfa m WHERE m.user_id = u.id AND m.enabled_at IS NOT NULL)
      );
$$;

-- last_used_at en çok 5 dakikada bir güncellenir; satır kilidi beklemeden atlanır.
CREATE OR REPLACE FUNCTION pat_touch(p_id uuid)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
    UPDATE personal_access_tokens
    SET last_used_at = now()
    WHERE id = p_id
      AND (last_used_at IS NULL OR last_used_at < now() - interval '5 minutes');
$$;

REVOKE ALL ON FUNCTION pat_authenticate(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION pat_touch(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pat_authenticate(text) TO hosting_app;
GRANT EXECUTE ON FUNCTION pat_touch(uuid) TO hosting_app;
