-- Encrypted before-values for sensitive profile change investigations.
CREATE TABLE IF NOT EXISTS user_profile_change_history (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    changed_fields jsonb NOT NULL CHECK (jsonb_typeof(changed_fields) = 'array'),
    previous_values text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS user_profile_change_history_user_created_idx
    ON user_profile_change_history (user_id, created_at DESC);

ALTER TABLE user_profile_change_history ENABLE ROW LEVEL SECURITY;
GRANT INSERT ON user_profile_change_history TO hosting_app;

DROP POLICY IF EXISTS user_profile_change_history_self_insert ON user_profile_change_history;
CREATE POLICY user_profile_change_history_self_insert ON user_profile_change_history
    FOR INSERT TO hosting_app
    WITH CHECK (user_id = app_current_user_id());
