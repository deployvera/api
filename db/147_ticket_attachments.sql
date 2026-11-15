-- Destek mesajı ekleri: küçük, taranmış dosyalar PostgreSQL'de tutulur.
-- İndirme yalnız talep sahibi veya yönetici API ucu üzerinden yapılır.

CREATE TABLE IF NOT EXISTS ticket_attachments (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ticket_id    UUID NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    message_id   UUID NOT NULL REFERENCES ticket_messages(id) ON DELETE CASCADE,
    uploader_id  UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    filename     TEXT NOT NULL,
    mime_type    TEXT NOT NULL,
    size_bytes   INTEGER NOT NULL,
    sha256       TEXT NOT NULL,
    scan_engine  TEXT NOT NULL DEFAULT 'clamav',
    content      BYTEA NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT ticket_attachments_filename_length CHECK (char_length(filename) BETWEEN 1 AND 180),
    CONSTRAINT ticket_attachments_size CHECK (size_bytes BETWEEN 1 AND 5242880),
    CONSTRAINT ticket_attachments_mime CHECK (mime_type IN ('image/jpeg','image/png','image/webp','application/pdf','text/plain','text/csv')),
    CONSTRAINT ticket_attachments_sha256 CHECK (sha256 ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS ticket_attachments_ticket_idx ON ticket_attachments(ticket_id, created_at);
CREATE INDEX IF NOT EXISTS ticket_attachments_message_idx ON ticket_attachments(message_id, created_at);

ALTER TABLE ticket_attachments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ticket_attachments_self_select ON ticket_attachments;
CREATE POLICY ticket_attachments_self_select ON ticket_attachments
    FOR SELECT TO hosting_app
    USING (EXISTS (
        SELECT 1 FROM tickets t
        WHERE t.id = ticket_attachments.ticket_id
          AND t.user_id = app_current_user_id()
    ));

DROP POLICY IF EXISTS ticket_attachments_self_insert ON ticket_attachments;
CREATE POLICY ticket_attachments_self_insert ON ticket_attachments
    FOR INSERT TO hosting_app
    WITH CHECK (
        uploader_id = app_current_user_id()
        AND EXISTS (
            SELECT 1
            FROM tickets t
            JOIN ticket_messages tm ON tm.ticket_id = t.id
            WHERE t.id = ticket_attachments.ticket_id
              AND tm.id = ticket_attachments.message_id
              AND tm.sender_id = app_current_user_id()
              AND tm.sender_role = 'CUSTOMER'
              AND t.user_id = app_current_user_id()
        )
    );

GRANT SELECT, INSERT ON ticket_attachments TO hosting_app;

-- Yönetici okuması: uygulama rolü RLS'e tabi olduğundan (admin_get_ticket gibi)
-- SECURITY DEFINER işlevlerle yapılır.
CREATE OR REPLACE FUNCTION admin_list_ticket_attachments(p_ticket_id uuid)
RETURNS TABLE (
    id uuid, ticket_id uuid, message_id uuid, filename text,
    mime_type text, size_bytes integer, sha256 text, created_at timestamptz
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
    SELECT a.id, a.ticket_id, a.message_id, a.filename, a.mime_type,
           a.size_bytes, a.sha256, a.created_at
    FROM ticket_attachments a WHERE a.ticket_id = p_ticket_id ORDER BY a.created_at;
$$;

CREATE OR REPLACE FUNCTION admin_get_ticket_attachment(p_ticket_id uuid, p_attachment_id uuid)
RETURNS TABLE (
    id uuid, ticket_id uuid, message_id uuid, filename text,
    mime_type text, size_bytes integer, sha256 text, content bytea
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
    SELECT a.id, a.ticket_id, a.message_id, a.filename, a.mime_type,
           a.size_bytes, a.sha256, a.content
    FROM ticket_attachments a
    WHERE a.id = p_attachment_id AND a.ticket_id = p_ticket_id;
$$;

REVOKE ALL ON FUNCTION admin_list_ticket_attachments(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_get_ticket_attachment(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_list_ticket_attachments(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_get_ticket_attachment(uuid, uuid) TO hosting_app;
