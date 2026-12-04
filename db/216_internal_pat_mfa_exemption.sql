-- Internal kipinde yalnız PAT kimlik doğrulaması bu MFA'sız aramayı kullanır.
-- OAuth jetonları pat_authenticate_internal üzerinden doğrulanmaz.
CREATE OR REPLACE FUNCTION pat_authenticate_internal(p_hash text)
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
      AND u.status = 'ACTIVE';
$$;
REVOKE ALL ON FUNCTION pat_authenticate_internal(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pat_authenticate_internal(text) TO hosting_app;
