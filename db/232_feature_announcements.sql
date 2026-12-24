-- 232 — Yönetici MCP `send_error_tracking_announcement`: tek seferlik özellik duyurusu (ör. hata takibi) için tekilleştirme kaydı.
-- 1) admin_mcp_approvals.action izinli listesine 'send_error_tracking_announcement' eklenir (db/184 ile aynı yöntem).
-- 2) feature_announcements: (kullanıcı, anahtar) başına en çok BİR duyuru. Gönderimden ÖNCE ayrılır (reserve), kesin gönderilmeyenlerde
--    geri alınır (release); araç yeniden çalışsa bile aynı kullanıcıya ikinci posta gitmez. Adres saklanmaz.
-- Sunucu tarafı tablo: RLS açık, politika yok, uygulama rolüne doğrudan yetki yok; erişim yalnız SECURITY DEFINER fonksiyonlarıyla
-- ve yalnız kullanıcı bağlamı OLMAYAN (sunucu / MCP) oturumdan (db/229–231 ile aynı koruma).
-- Geri almak: DROP FUNCTION feature_announcement_reserve(uuid, text), feature_announcement_release(uuid, text);
--   DROP TABLE feature_announcements; ve admin_mcp_approvals_action_check kısıtını 184'teki listeyle yeniden kurun
--   (önce action = 'send_error_tracking_announcement' satırlarını silin).

ALTER TABLE admin_mcp_approvals DROP CONSTRAINT IF EXISTS admin_mcp_approvals_action_check;
ALTER TABLE admin_mcp_approvals ADD CONSTRAINT admin_mcp_approvals_action_check
    CHECK (action IN ('redeploy_deployment', 'restart_deployment', 'cancel_build', 'reply_ticket', 'send_upgrade_offer', 'send_error_tracking_announcement'));

CREATE TABLE IF NOT EXISTS feature_announcements (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key     text NOT NULL CHECK (key ~ '^[a-z0-9][a-z0-9_-]{2,59}$'),
    sent_at timestamptz NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, key)
);

ALTER TABLE feature_announcements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE feature_announcements FROM PUBLIC, hosting_app;

-- Ayırma: tek koşullu yazım; true = bu çağrı ayırdı (gönderebilir), false = zaten ayrılmış/gönderilmiş.
CREATE OR REPLACE FUNCTION feature_announcement_reserve(p_user_id uuid, p_key text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_user uuid;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'FEATURE_ANNOUNCEMENT_SERVER_ONLY'; END IF;
    INSERT INTO feature_announcements (user_id, key) VALUES (p_user_id, p_key)
    ON CONFLICT (user_id, key) DO NOTHING
    RETURNING user_id INTO v_user;
    RETURN v_user IS NOT NULL;
END;
$$;

-- Kesin gönderilmeyen (bastırılmış, alan adı, SMTP reddi) alıcı için ayırmayı geri alır; sonra yeniden denenebilir.
CREATE OR REPLACE FUNCTION feature_announcement_release(p_user_id uuid, p_key text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'FEATURE_ANNOUNCEMENT_SERVER_ONLY'; END IF;
    DELETE FROM feature_announcements WHERE user_id = p_user_id AND key = p_key;
END;
$$;

REVOKE ALL ON FUNCTION feature_announcement_reserve(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION feature_announcement_release(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feature_announcement_reserve(uuid, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION feature_announcement_release(uuid, text) TO hosting_app;
