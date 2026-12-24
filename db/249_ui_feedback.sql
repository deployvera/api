-- 249 — Yeni paneli (Harman) bırakıp eski görünüme dönen kullanıcının isteğe bağlı geri bildirimi.
--
-- Belirti: eski görünüme geçiş sessizdi; kullanıcının yeni görünümde neyi beğenmediğini bilmiyorduk.
-- Çözüm: geçişte açılan küçük diyalog sabit nedenler listesi + en çok 500 karakterlik not gönderir.
-- Nedenler uygulamada sabit listeden doğrulanır (src/lib/ui-feedback.js); tabloda yalnız biçim denetlenir.
-- Satır kullanıcıya aittir (RLS); admin yalnız admin_list_ui_feedback() ile okur.

CREATE TABLE IF NOT EXISTS ui_feedback (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind       text NOT NULL CHECK (kind = 'harman_to_classic'),
    reasons    text[] NOT NULL DEFAULT '{}' CHECK (cardinality(reasons) <= 10),
    note       text NOT NULL DEFAULT '' CHECK (char_length(note) <= 500),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ui_feedback_created_idx ON ui_feedback (created_at DESC);
CREATE INDEX IF NOT EXISTS ui_feedback_user_idx ON ui_feedback (user_id, created_at DESC);

ALTER TABLE ui_feedback ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ui_feedback_self ON ui_feedback;
CREATE POLICY ui_feedback_self ON ui_feedback
    FOR ALL TO hosting_app
    USING (user_id = app_current_user_id())
    WITH CHECK (user_id = app_current_user_id());
GRANT SELECT, INSERT ON ui_feedback TO hosting_app;

CREATE OR REPLACE FUNCTION admin_list_ui_feedback(p_limit integer DEFAULT 50)
RETURNS TABLE (
    id uuid,
    user_email text,
    kind text,
    reasons text[],
    note text,
    created_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT app_is_admin() THEN
        RAISE EXCEPTION 'ADMIN_ONLY';
    END IF;
    RETURN QUERY
    SELECT f.id, u.email::text, f.kind, f.reasons, f.note, f.created_at
    FROM ui_feedback f
    JOIN users u ON u.id = f.user_id
    ORDER BY f.created_at DESC
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
END;
$$;

REVOKE ALL ON FUNCTION admin_list_ui_feedback(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_list_ui_feedback(integer) TO hosting_app;

COMMENT ON TABLE ui_feedback IS 'Harman -> eski görünüm geçişinde isteğe bağlı neden ve not; kullanıcıya ait (RLS), admin işlev üzerinden okur.';
