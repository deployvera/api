-- Kullanıcı ve yönetici hareketlerini tek bir kronolojik yönetim akışında
-- göstermek için gövde/içerik toplamayan, yalnız operasyon metadatası tutan
-- değiştirilemez etkinlik kaydı.

CREATE TABLE IF NOT EXISTS user_activity_events (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID REFERENCES users(id) ON DELETE SET NULL,
    actor_email  TEXT NOT NULL,
    actor_role   TEXT NOT NULL DEFAULT 'user',
    action       TEXT NOT NULL,
    target_type  TEXT,
    target_id    TEXT,
    success      BOOLEAN NOT NULL,
    http_status  INTEGER NOT NULL CHECK (http_status BETWEEN 100 AND 599),
    method       TEXT NOT NULL,
    route        TEXT NOT NULL,
    ip           TEXT,
    user_agent   TEXT,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS user_activity_created_idx
    ON user_activity_events (created_at DESC);
CREATE INDEX IF NOT EXISTS user_activity_user_idx
    ON user_activity_events (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS user_activity_action_idx
    ON user_activity_events (action, created_at DESC);

ALTER TABLE user_activity_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON user_activity_events FROM PUBLIC;
REVOKE ALL ON user_activity_events FROM hosting_app;

CREATE OR REPLACE FUNCTION record_user_activity(
    p_user_id uuid,
    p_actor_email text,
    p_actor_role text,
    p_action text,
    p_target_type text,
    p_target_id text,
    p_success boolean,
    p_http_status integer,
    p_method text,
    p_route text,
    p_ip text,
    p_user_agent text
)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    INSERT INTO user_activity_events (
        user_id, actor_email, actor_role, action, target_type, target_id,
        success, http_status, method, route, ip, user_agent
    ) VALUES (
        p_user_id,
        left(coalesce(nullif(trim(p_actor_email), ''), 'unknown'), 320),
        left(coalesce(nullif(trim(p_actor_role), ''), 'user'), 32),
        left(coalesce(nullif(trim(p_action), ''), 'USER_MUTATION'), 100),
        left(nullif(trim(p_target_type), ''), 64),
        left(nullif(trim(p_target_id), ''), 200),
        p_success,
        greatest(100, least(p_http_status, 599)),
        left(upper(coalesce(p_method, 'UNKNOWN')), 12),
        left(coalesce(nullif(trim(p_route), ''), '/unknown'), 500),
        left(nullif(trim(p_ip), ''), 100),
        left(nullif(trim(p_user_agent), ''), 500)
    );
$$;

-- Yönetim ekranının tek sorgusu: yeni kullanıcı hareketleri, giriş denemeleri
-- ve mevcut yönetici denetim kayıtları aynı şemaya çevrilir. İçerik, parola,
-- token, env değeri, ödeme verisi ve destek mesajı bu akışa girmez.
CREATE OR REPLACE FUNCTION admin_list_activity(p_limit integer DEFAULT 200)
RETURNS TABLE (
    id uuid,
    actor_id uuid,
    actor_email text,
    actor_role text,
    source text,
    action text,
    target_type text,
    target_id text,
    detail jsonb,
    success boolean,
    ip text,
    user_agent text,
    created_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT feed.id, feed.actor_id, feed.actor_email, feed.actor_role,
           feed.source, feed.action, feed.target_type, feed.target_id,
           feed.detail, feed.success, feed.ip, feed.user_agent, feed.created_at
    FROM (
        SELECT e.id, e.user_id AS actor_id, e.actor_email, e.actor_role,
               'USER'::text AS source, e.action, e.target_type, e.target_id,
               jsonb_build_object(
                   'method', e.method,
                   'route', e.route,
                   'httpStatus', e.http_status
               ) AS detail,
               e.success, e.ip, e.user_agent, e.created_at
        FROM user_activity_events e

        UNION ALL

        SELECT l.id, l.user_id AS actor_id, l.email AS actor_email,
               'user'::text AS actor_role, 'LOGIN'::text AS source,
               CASE WHEN l.success THEN 'LOGIN_SUCCESS' ELSE 'LOGIN_FAILED' END AS action,
               'user'::text AS target_type, l.user_id::text AS target_id,
               jsonb_strip_nulls(jsonb_build_object('reason', l.reason)) AS detail,
               l.success, l.ip, l.user_agent, l.created_at
        FROM login_events l

        UNION ALL

        SELECT a.id, a.admin_id AS actor_id, u.email::text AS actor_email,
               'admin'::text AS actor_role, 'ADMIN'::text AS source,
               a.action, a.target_type, a.target_id,
               CASE WHEN a.action = 'INVOICE_TRANSFER_APPROVE'
                    THEN coalesce(a.detail, '{}'::jsonb) - 'reference' - 'transferDescription'
                    ELSE a.detail END AS detail,
               CASE WHEN a.detail->>'success' = 'false' THEN false ELSE true END AS success,
               a.ip, NULL::text AS user_agent, a.created_at
        FROM admin_audit a
        JOIN users u ON u.id = a.admin_id
    ) AS feed
    ORDER BY feed.created_at DESC
    LIMIT greatest(1, least(p_limit, 500));
$$;

REVOKE ALL ON FUNCTION record_user_activity(uuid, text, text, text, text, text, boolean, integer, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_list_activity(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_user_activity(uuid, text, text, text, text, text, boolean, integer, text, text, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_list_activity(integer) TO hosting_app;
