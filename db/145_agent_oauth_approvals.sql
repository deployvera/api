-- Ajan OAuth girişi (AGENT_OAUTH_ENABLED) ve riskli işlem onayları (PAT + OAuth erişim jetonları).
-- Jetonlar (dvo_/dvr_) yalnız sha256 özetiyle saklanır. Tüm kimlik doğrulama/rotasyon
-- işlemleri SECURITY DEFINER fonksiyonlarla yapılır; uygulama rolü jeton tablosunu doğrudan okuyamaz.

-- 1) "Her dağıtımda onay iste" seçeneği (PAT)
ALTER TABLE personal_access_tokens ADD COLUMN IF NOT EXISTS require_deploy_approval boolean NOT NULL DEFAULT false;

DROP FUNCTION IF EXISTS pat_authenticate(text);
CREATE FUNCTION pat_authenticate(p_hash text)
RETURNS TABLE (id uuid, user_id uuid, email text, scopes text[], token_prefix text, last_used_at timestamptz,
               require_deploy_approval boolean, label text)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
    SELECT t.id, t.user_id, u.email::text, t.scopes, t.token_prefix, t.last_used_at,
           t.require_deploy_approval, t.name
    FROM personal_access_tokens t
    JOIN users u ON u.id = t.user_id
    WHERE t.token_hash = p_hash
      AND t.revoked_at IS NULL
      AND t.expires_at > now()
      AND u.status = 'ACTIVE'
      AND (
        lower(coalesce(u.role, '')) <> 'admin'
        OR EXISTS (SELECT 1 FROM user_mfa m WHERE m.user_id = u.id AND m.enabled_at IS NOT NULL)
      );
$$;
REVOKE ALL ON FUNCTION pat_authenticate(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pat_authenticate(text) TO hosting_app;

-- 2) OAuth istemcileri (yalnız DCR kayıtları; CIMD belgeleri Redis'te önbelleklenir)
CREATE TABLE IF NOT EXISTS oauth_clients (
    client_id      text PRIMARY KEY CHECK (client_id ~ '^dvc_[A-Za-z0-9_-]{22,64}$'),
    client_name    text NOT NULL CHECK (char_length(client_name) BETWEEN 1 AND 100),
    redirect_uris  text[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 5),
    created_at     timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON oauth_clients FROM PUBLIC, hosting_app;
GRANT SELECT, INSERT ON oauth_clients TO hosting_app;
GRANT DELETE ON oauth_clients TO hosting_app;

-- 3) Bağlantılar (kullanıcının bir uygulamaya verdiği izin)
CREATE TABLE IF NOT EXISTS oauth_grants (
    id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id                text NOT NULL,
    client_name              text NOT NULL CHECK (char_length(client_name) BETWEEN 1 AND 100),
    scopes                   text[] NOT NULL CHECK (
        scopes <@ ARRAY['read', 'deploy', 'env']::text[] AND 'read' = ANY (scopes)
    ),
    require_deploy_approval  boolean NOT NULL DEFAULT false,
    created_at               timestamptz NOT NULL DEFAULT now(),
    expires_at               timestamptz NOT NULL,
    last_used_at             timestamptz,
    revoked_at               timestamptz
);
CREATE INDEX IF NOT EXISTS oauth_grants_user_idx ON oauth_grants (user_id) WHERE revoked_at IS NULL;

ALTER TABLE oauth_grants ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS oauth_grants_own ON oauth_grants;
CREATE POLICY oauth_grants_own ON oauth_grants
    FOR ALL TO hosting_app
    USING (user_id = app_current_user_id())
    WITH CHECK (user_id = app_current_user_id());
REVOKE ALL ON oauth_grants FROM PUBLIC, hosting_app;
GRANT SELECT ON oauth_grants TO hosting_app;
GRANT UPDATE (revoked_at) ON oauth_grants TO hosting_app;

-- 4) Erişim/yenileme jetonları (yalnız özet). Uygulama rolünün doğrudan erişimi YOK.
CREATE TABLE IF NOT EXISTS oauth_tokens (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    grant_id    uuid NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
    kind        text NOT NULL CHECK (kind IN ('access', 'refresh')),
    token_hash  text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    scopes      text[] NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    expires_at  timestamptz NOT NULL,
    used_at     timestamptz
);
CREATE INDEX IF NOT EXISTS oauth_tokens_grant_idx ON oauth_tokens (grant_id);
ALTER TABLE oauth_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON oauth_tokens FROM PUBLIC, hosting_app;

-- 5) Riskli işlem onayları
CREATE TABLE IF NOT EXISTS agent_approvals (
    id            text PRIMARY KEY CHECK (id ~ '^apr_[A-Za-z0-9_-]{20,40}$'),
    user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_kind    text NOT NULL CHECK (token_kind IN ('pat', 'oauth')),
    token_id      uuid NOT NULL,
    token_label   text NOT NULL DEFAULT '',
    method        text NOT NULL,
    route         text NOT NULL,
    params        jsonb NOT NULL,
    body_hash     text NOT NULL CHECK (body_hash ~ '^[0-9a-f]{64}$'),
    action        jsonb NOT NULL,
    status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'used')),
    created_at    timestamptz NOT NULL DEFAULT now(),
    expires_at    timestamptz NOT NULL,
    decided_at    timestamptz,
    used_at       timestamptz
);
CREATE INDEX IF NOT EXISTS agent_approvals_user_idx ON agent_approvals (user_id, created_at DESC);
ALTER TABLE agent_approvals ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS agent_approvals_own ON agent_approvals;
CREATE POLICY agent_approvals_own ON agent_approvals
    FOR ALL TO hosting_app
    USING (user_id = app_current_user_id())
    WITH CHECK (user_id = app_current_user_id());
REVOKE ALL ON agent_approvals FROM PUBLIC, hosting_app;
GRANT SELECT, INSERT ON agent_approvals TO hosting_app;
GRANT UPDATE (status, decided_at, used_at) ON agent_approvals TO hosting_app;

-- 6) OAuth fonksiyonları

-- Yetkilendirme kodu değişiminde: bağlantı + erişim + yenileme jetonu oluşturur.
-- Kullanıcı ACTIVE değilse veya MFA'sız yöneticiyse NULL döner.
CREATE OR REPLACE FUNCTION oauth_issue_grant(
    p_user uuid, p_client_id text, p_client_name text, p_scopes text[], p_require_deploy boolean, p_days int,
    p_access_hash text, p_access_seconds int, p_refresh_hash text)
RETURNS TABLE (grant_id uuid, access_expires_at timestamptz, grant_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
    v_grant uuid;
    v_exp timestamptz := now() + make_interval(days => p_days);
    v_access_exp timestamptz;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM users u WHERE u.id = p_user AND u.status = 'ACTIVE'
          AND (lower(coalesce(u.role, '')) <> 'admin'
               OR EXISTS (SELECT 1 FROM user_mfa m WHERE m.user_id = u.id AND m.enabled_at IS NOT NULL))
    ) THEN
        RETURN;
    END IF;
    INSERT INTO oauth_grants (user_id, client_id, client_name, scopes, require_deploy_approval, expires_at)
    VALUES (p_user, p_client_id, p_client_name, p_scopes, p_require_deploy, v_exp)
    RETURNING id INTO v_grant;
    v_access_exp := least(now() + make_interval(secs => p_access_seconds), v_exp);
    INSERT INTO oauth_tokens (grant_id, kind, token_hash, scopes, expires_at)
    VALUES (v_grant, 'access', p_access_hash, p_scopes, v_access_exp),
           (v_grant, 'refresh', p_refresh_hash, p_scopes, v_exp);
    grant_id := v_grant; access_expires_at := v_access_exp; grant_expires_at := v_exp;
    RETURN NEXT;
END;
$$;

-- Erişim jetonu doğrulama (pat_authenticate ile aynı şekil; kind=access).
CREATE OR REPLACE FUNCTION oauth_authenticate(p_hash text)
RETURNS TABLE (id uuid, user_id uuid, email text, scopes text[], require_deploy_approval boolean, label text)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
    SELECT g.id, g.user_id, u.email::text, t.scopes, g.require_deploy_approval, g.client_name
    FROM oauth_tokens t
    JOIN oauth_grants g ON g.id = t.grant_id
    JOIN users u ON u.id = g.user_id
    WHERE t.token_hash = p_hash
      AND t.kind = 'access'
      AND t.expires_at > now()
      AND g.revoked_at IS NULL
      AND g.expires_at > now()
      AND u.status = 'ACTIVE'
      AND (
        lower(coalesce(u.role, '')) <> 'admin'
        OR EXISTS (SELECT 1 FROM user_mfa m WHERE m.user_id = u.id AND m.enabled_at IS NOT NULL)
      );
$$;

CREATE OR REPLACE FUNCTION oauth_touch(p_id uuid)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
    UPDATE oauth_grants SET last_used_at = now()
    WHERE id = p_id AND (last_used_at IS NULL OR last_used_at < now() - interval '5 minutes');
$$;

-- Yenileme jetonu rotasyonu. status: ok | invalid | reuse | invalid_scope.
-- Eski yenileme jetonunun yeniden kullanımı bağlantıyı tümüyle iptal eder (commit edilir).
CREATE OR REPLACE FUNCTION oauth_refresh(
    p_hash text, p_client_id text, p_scopes text[],
    p_new_access_hash text, p_access_seconds int, p_new_refresh_hash text)
RETURNS TABLE (status text, grant_id uuid, scopes text[], access_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
    t oauth_tokens%ROWTYPE;
    g oauth_grants%ROWTYPE;
    v_scopes text[];
    v_access_exp timestamptz;
BEGIN
    SELECT * INTO t FROM oauth_tokens WHERE token_hash = p_hash AND kind = 'refresh' FOR UPDATE;
    IF NOT FOUND THEN status := 'invalid'; RETURN NEXT; RETURN; END IF;
    SELECT * INTO g FROM oauth_grants WHERE id = t.grant_id FOR UPDATE;
    IF g.client_id <> p_client_id THEN status := 'invalid'; RETURN NEXT; RETURN; END IF;
    IF t.used_at IS NOT NULL THEN
        UPDATE oauth_grants SET revoked_at = coalesce(revoked_at, now()) WHERE id = g.id;
        status := 'reuse'; grant_id := g.id; RETURN NEXT; RETURN;
    END IF;
    IF g.revoked_at IS NOT NULL OR g.expires_at <= now() OR t.expires_at <= now()
       OR NOT EXISTS (
            SELECT 1 FROM users u WHERE u.id = g.user_id AND u.status = 'ACTIVE'
              AND (lower(coalesce(u.role, '')) <> 'admin'
                   OR EXISTS (SELECT 1 FROM user_mfa m WHERE m.user_id = u.id AND m.enabled_at IS NOT NULL))
       ) THEN
        status := 'invalid'; RETURN NEXT; RETURN;
    END IF;
    IF p_scopes IS NULL THEN v_scopes := t.scopes;
    ELSIF p_scopes <@ t.scopes AND 'read' = ANY (p_scopes) THEN v_scopes := p_scopes;
    ELSE status := 'invalid_scope'; RETURN NEXT; RETURN;
    END IF;
    UPDATE oauth_tokens SET used_at = now() WHERE id = t.id;
    v_access_exp := least(now() + make_interval(secs => p_access_seconds), g.expires_at);
    INSERT INTO oauth_tokens (grant_id, kind, token_hash, scopes, expires_at)
    VALUES (g.id, 'access', p_new_access_hash, v_scopes, v_access_exp),
           (g.id, 'refresh', p_new_refresh_hash, v_scopes, g.expires_at);
    status := 'ok'; grant_id := g.id; scopes := v_scopes; access_expires_at := v_access_exp;
    RETURN NEXT;
END;
$$;

-- RFC 7009: istemciye ait jeton verilirse bağlantı iptal edilir; bilinmeyen jeton sessizce yok sayılır.
CREATE OR REPLACE FUNCTION oauth_revoke_by_token(p_hash text, p_client_id text)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
    UPDATE oauth_grants g SET revoked_at = now()
    FROM oauth_tokens t
    WHERE t.token_hash = p_hash AND t.grant_id = g.id AND (p_client_id IS NULL OR g.client_id = p_client_id) AND g.revoked_at IS NULL;
$$;

REVOKE ALL ON FUNCTION oauth_issue_grant(uuid, text, text, text[], boolean, int, text, int, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION oauth_authenticate(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION oauth_touch(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oauth_refresh(text, text, text[], text, int, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION oauth_revoke_by_token(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION oauth_issue_grant(uuid, text, text, text[], boolean, int, text, int, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION oauth_authenticate(text) TO hosting_app;
GRANT EXECUTE ON FUNCTION oauth_touch(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION oauth_refresh(text, text, text[], text, int, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION oauth_revoke_by_token(text, text) TO hosting_app;
