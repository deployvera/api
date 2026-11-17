-- Yönetici MCP yazma eylemleri için tarayıcı onayı (kurucu + admin TOTP).
-- Müşteri ajan onaylarından (agent_approvals) AYRI bir tablodur; karıştırılmaz.
-- Tabloya uygulama rolünün doğrudan erişimi YOKTUR: onay sayfası yalnızca aşağıdaki
-- SECURITY DEFINER fonksiyonlarla okur/karar verir. MCP sunucusu tablo sahibi olarak yazar.

CREATE TABLE IF NOT EXISTS admin_mcp_approvals (
    id            text PRIMARY KEY CHECK (id ~ '^apr_admin_[A-Za-z0-9_-]{20,40}$'),
    action        text NOT NULL CHECK (action IN ('redeploy_deployment', 'restart_deployment', 'cancel_build', 'reply_ticket')),
    target_id     text NOT NULL CHECK (char_length(target_id) BETWEEN 1 AND 200),
    payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
    payload_hash  text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
    summary       text NOT NULL CHECK (char_length(summary) BETWEEN 1 AND 300),
    status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'used')),
    created_at    timestamptz NOT NULL DEFAULT now(),
    expires_at    timestamptz NOT NULL,
    decided_at    timestamptz,
    decided_by    uuid REFERENCES users(id) ON DELETE RESTRICT,
    used_at       timestamptz
);
CREATE INDEX IF NOT EXISTS admin_mcp_approvals_pending_idx ON admin_mcp_approvals (created_at DESC) WHERE status = 'pending';

ALTER TABLE admin_mcp_approvals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON admin_mcp_approvals FROM PUBLIC, hosting_app;

-- Onay sayfası için okuma: yalnız admin rolü; süresi dolan bekleyen onay 'expired' görünür.
CREATE OR REPLACE FUNCTION admin_mcp_approval_get(p_id text, p_admin_id uuid)
RETURNS TABLE (id text, action text, target_id text, payload jsonb, summary text, status text,
               created_at timestamptz, expires_at timestamptz, decided_at timestamptz)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
    SELECT a.id, a.action, a.target_id, a.payload, a.summary,
           CASE WHEN a.status = 'pending' AND a.expires_at <= now() THEN 'expired' ELSE a.status END,
           a.created_at, a.expires_at, a.decided_at
    FROM admin_mcp_approvals a
    WHERE a.id = p_id
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = p_admin_id AND u.role = 'admin');
$$;

-- Karar: yalnız admin ve yalnız bekleyen, süresi dolmamış onay. Sonuç metin olarak döner:
-- approved | denied | expired | not_pending | not_found
CREATE OR REPLACE FUNCTION admin_mcp_approval_decide(p_id text, p_admin_id uuid, p_decision text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_row admin_mcp_approvals%ROWTYPE;
BEGIN
    IF p_decision NOT IN ('approved', 'denied') THEN RETURN 'not_found'; END IF;
    PERFORM 1 FROM users u WHERE u.id = p_admin_id AND u.role = 'admin';
    IF NOT FOUND THEN RETURN 'not_found'; END IF;
    SELECT * INTO v_row FROM admin_mcp_approvals WHERE id = p_id FOR UPDATE;
    IF NOT FOUND THEN RETURN 'not_found'; END IF;
    IF v_row.status = 'pending' AND v_row.expires_at <= now() THEN
        UPDATE admin_mcp_approvals SET status = 'expired' WHERE id = p_id;
        RETURN 'expired';
    END IF;
    IF v_row.status <> 'pending' THEN RETURN 'not_pending'; END IF;
    UPDATE admin_mcp_approvals
       SET status = p_decision, decided_at = now(), decided_by = p_admin_id
     WHERE id = p_id;
    RETURN p_decision;
END;
$$;

REVOKE ALL ON FUNCTION admin_mcp_approval_get(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_mcp_approval_decide(text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_mcp_approval_get(text, uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_mcp_approval_decide(text, uuid, text) TO hosting_app;
