-- 184 — Yönetici MCP `send_upgrade_offer`: kişisel "ömür boyu indirim" teşekkür e-postası.
-- 1) admin_mcp_approvals.action izinli listesine 'send_upgrade_offer' eklenir (onay sayfası fonksiyonları değişmez:
--    admin_mcp_approval_get zaten payload jsonb döndürür).
-- 2) upgrade_offer_sends: bir kullanıcıya aynı teklifin İKİNCİ kez gitmesini engelleyen tekilleştirme kaydı.
--    Gönderimden ÖNCE ON CONFLICT DO NOTHING ile eklenir; araç yeniden çalışsa bile aynı kullanıcıya posta gitmez.
--    Adres saklanmaz. Tabloya yalnız sahip (MCP) erişir; uygulama rolünün erişimi yoktur.
-- Geri almak: DROP TABLE upgrade_offer_sends; ve admin_mcp_approvals_action_check kısıtını 150'deki listeyle yeniden kurun
--            (önce action = 'send_upgrade_offer' satırlarını silin).

ALTER TABLE admin_mcp_approvals DROP CONSTRAINT IF EXISTS admin_mcp_approvals_action_check;
ALTER TABLE admin_mcp_approvals ADD CONSTRAINT admin_mcp_approvals_action_check
    CHECK (action IN ('redeploy_deployment', 'restart_deployment', 'cancel_build', 'reply_ticket', 'send_upgrade_offer'));

CREATE TABLE IF NOT EXISTS upgrade_offer_sends (
    user_id         uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    code            text NOT NULL CHECK (char_length(code) BETWEEN 3 AND 40),
    approval_id     text,
    admin_id        uuid REFERENCES users(id) ON DELETE SET NULL,
    sent_at         timestamptz NOT NULL DEFAULT now(),
    email_outbox_id uuid REFERENCES email_outbox(id) ON DELETE SET NULL
);

ALTER TABLE upgrade_offer_sends ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON upgrade_offer_sends FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hosting_app') THEN
    EXECUTE 'REVOKE ALL ON upgrade_offer_sends FROM hosting_app';
  END IF;
END $$;
