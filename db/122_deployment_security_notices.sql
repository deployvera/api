CREATE TABLE deployment_security_notices (
    deployment_id uuid PRIMARY KEY REFERENCES deployments(id) ON DELETE CASCADE,
    owner_id uuid NOT NULL,
    state text NOT NULL CHECK (state IN ('INVESTIGATING', 'CONTAINED', 'RESOLVED')),
    detected_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE deployment_security_notices ENABLE ROW LEVEL SECURITY;

CREATE POLICY deployment_security_notices_owner_read
    ON deployment_security_notices FOR SELECT TO hosting_app
    USING (owner_id = app_current_user_id() AND EXISTS (
        SELECT 1 FROM deployments d
        WHERE d.id = deployment_security_notices.deployment_id AND d.user_id = app_current_user_id()
    ));

REVOKE ALL ON deployment_security_notices FROM PUBLIC, hosting_app;
GRANT SELECT ON deployment_security_notices TO hosting_app;

-- The API consumes a path-bound admin reauthentication grant before invoking this.
CREATE FUNCTION admin_set_deployment_security_notice(p_deployment_id uuid, p_state text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
    actor_id uuid := app_current_user_id();
    owner uuid;
    changed boolean;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = actor_id AND u.role = 'admin') THEN
        RAISE EXCEPTION 'Administrator required' USING ERRCODE = '42501';
    END IF;

    SELECT d.user_id INTO owner FROM deployments d WHERE d.id = p_deployment_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;

    IF p_state = 'RESOLVED' THEN
        UPDATE deployment_security_notices
        SET state = p_state, updated_at = now()
        WHERE deployment_id = p_deployment_id AND owner_id = owner AND state <> p_state;
        changed := FOUND;
    ELSE
        INSERT INTO deployment_security_notices AS n (deployment_id, owner_id, state)
        VALUES (p_deployment_id, owner, p_state)
        ON CONFLICT (deployment_id) DO UPDATE
        SET state = EXCLUDED.state, owner_id = EXCLUDED.owner_id, updated_at = now(),
            detected_at = CASE WHEN n.state = 'RESOLVED' OR n.owner_id <> EXCLUDED.owner_id THEN now() ELSE n.detected_at END
        WHERE n.state IS DISTINCT FROM EXCLUDED.state OR n.owner_id <> EXCLUDED.owner_id;
        changed := FOUND;
    END IF;

    IF changed THEN
        PERFORM admin_log(actor_id, 'DEPLOYMENT_SECURITY_NOTICE_UPDATE', 'deployment',
            p_deployment_id::text, jsonb_build_object('state', p_state));
    END IF;
    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION admin_set_deployment_security_notice(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_set_deployment_security_notice(uuid, text) TO hosting_app;
