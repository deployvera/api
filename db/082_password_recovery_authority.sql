-- Password-derived prelogin authority must match at the atomic write boundary.
CREATE FUNCTION auth_credential_matches(p_user_id uuid, p_credential text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER STABLE
SET search_path = public, pg_temp
AS $$
    SELECT EXISTS (SELECT 1 FROM users WHERE id = p_user_id AND status = 'ACTIVE'
      AND encode(digest(password::text, 'sha256'), 'hex') = p_credential);
$$;

CREATE FUNCTION auth_set_password_if_current(p_user_id uuid, p_password_hash text, p_credential text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE changed integer;
BEGIN
    UPDATE users SET password = p_password_hash, password_changed_at = NOW(),
      must_change_password = false, updated_at = NOW()
    WHERE id = p_user_id AND status = 'ACTIVE'
      AND encode(digest(password::text, 'sha256'), 'hex') = p_credential;
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed > 0;
END;
$$;

-- Pairing and recovery lock the same user before locking pairing/device rows.
CREATE FUNCTION auth_lock_mobile_admin(p_user_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    PERFORM 1 FROM users WHERE id = p_user_id AND role = 'admin' AND status = 'ACTIVE' FOR UPDATE;
    RETURN FOUND;
END;
$$;

CREATE FUNCTION revoke_mobile_on_password_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    DELETE FROM admin_mobile_pairings WHERE admin_id = NEW.id;
    UPDATE admin_mobile_devices SET revoked_at = NOW(), revoked_reason = 'PASSWORD_CHANGED', push_token = NULL
      WHERE admin_id = NEW.id AND revoked_at IS NULL;
    RETURN NEW;
END;
$$;
CREATE TRIGGER revoke_mobile_on_password_change AFTER UPDATE OF password ON users
FOR EACH ROW WHEN (OLD.password IS DISTINCT FROM NEW.password)
EXECUTE FUNCTION revoke_mobile_on_password_change();

REVOKE ALL ON FUNCTION auth_credential_matches(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_set_password_if_current(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_lock_mobile_admin(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION revoke_mobile_on_password_change() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_credential_matches(uuid, text),
  auth_set_password_if_current(uuid, text, text), auth_lock_mobile_admin(uuid) TO hosting_app;
