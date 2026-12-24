-- Giriş kayıtları: kim, ne zaman, hangi IP'den giriş yaptı (başarılı ve
-- başarısız denemeler).
--
-- admin_audit'ten farkı: admin_audit YÖNETİCİNİN yaptığı işlemleri
-- tutuyor, bu tablo ise MÜŞTERİLERİN oturum açma denemelerini. Yasal bir
-- anlaşmazlıkta ("ben giriş yapmadım" gibi) ya da şüpheli erişimde ilk
-- bakılacak yer burası.

CREATE TABLE IF NOT EXISTS login_events (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- Kullanıcı bulunamadıysa (yanlış e-posta) NULL kalır; yine de e-posta
    -- ve IP'nin kaydı tutulur — kaba kuvvet denemelerini görebilmek için.
    user_id     UUID REFERENCES users(id) ON DELETE SET NULL,
    email       TEXT NOT NULL,
    success     BOOLEAN NOT NULL,
    -- Başarısız girişte sebep: INVALID_CREDENTIALS, INACTIVE, MFA_INVALID vb.
    reason      TEXT,
    ip          TEXT,
    user_agent  TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS login_events_user_idx    ON login_events (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS login_events_created_idx ON login_events (created_at DESC);

-- RLS: kullanıcı kendi giriş geçmişini görebilir (ileride "son girişler"
-- gibi bir güvenlik ekranı için). Yazma yalnızca SECURITY DEFINER
-- fonksiyonundan; kullanıcı bağlamı olmayan (bulunamayan e-posta) satırlar
-- için de bu fonksiyon gerekiyor zaten.
ALTER TABLE login_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS login_events_self ON login_events;
CREATE POLICY login_events_self ON login_events
    FOR SELECT
    USING (user_id = current_setting('app.user_id', true)::uuid);

-- Bir giriş denemesi kaydeder. user_id NULL olabilir (e-posta bulunamadı).
CREATE OR REPLACE FUNCTION auth_log_login(
    p_user_id uuid,
    p_email text,
    p_success boolean,
    p_reason text,
    p_ip text,
    p_user_agent text
)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    INSERT INTO login_events (user_id, email, success, reason, ip, user_agent)
    VALUES (p_user_id, p_email, p_success, p_reason, p_ip, p_user_agent);
$$;

-- Yönetim görünümü: tüm kullanıcıların giriş denemeleri.
CREATE OR REPLACE FUNCTION admin_list_logins(
    p_limit integer DEFAULT 100,
    p_offset integer DEFAULT 0,
    p_success_only boolean DEFAULT false
)
RETURNS TABLE (
    id uuid, user_id uuid, email text, success boolean, reason text,
    ip text, user_agent text, created_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT id, user_id, email, success, reason, ip, user_agent, created_at
    FROM login_events
    WHERE NOT p_success_only OR success = true
    ORDER BY created_at DESC
    LIMIT GREATEST(p_limit, 0) OFFSET GREATEST(p_offset, 0);
$$;

REVOKE ALL ON login_events FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_log_login(uuid, text, boolean, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_list_logins(integer, integer, boolean) FROM PUBLIC;

GRANT SELECT ON login_events TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_log_login(uuid, text, boolean, text, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_list_logins(integer, integer, boolean) TO hosting_app;
