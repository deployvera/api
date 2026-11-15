ALTER TABLE deployment_security_notices
    ADD COLUMN advisory_cve text CHECK (advisory_cve ~ '^CVE-[0-9]{4}-[0-9]{4,10}$'),
    ADD COLUMN advisory_component text CHECK (advisory_component ~ '^[A-Za-z0-9@][A-Za-z0-9 @./_+()-]{0,79}$'),
    ADD COLUMN advisory_fixed_version text CHECK (advisory_fixed_version ~ '^[A-Za-z0-9][A-Za-z0-9._+-]{0,49}$'),
    ADD COLUMN advisory_reviewed_at timestamptz,
    ADD CONSTRAINT deployment_security_advisory_complete CHECK (
        num_nonnulls(advisory_cve, advisory_component, advisory_fixed_version, advisory_reviewed_at) IN (0, 4)
    );

-- One rolling 24h attempt per owner, even when several projects are affected.
CREATE TABLE critical_security_mail_attempts (
    owner_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    attempted_at timestamptz NOT NULL
);
REVOKE ALL ON critical_security_mail_attempts FROM PUBLIC, hosting_app;

CREATE FUNCTION admin_set_deployment_security_advisory(
    p_deployment_id uuid, p_state text, p_cve text, p_component text, p_fixed_version text
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT admin_set_deployment_security_notice(p_deployment_id, p_state) THEN
        RETURN false;
    END IF;

    -- A resolved notice retains the advisory displayed to the same owner.
    IF p_state <> 'RESOLVED' THEN
        UPDATE deployment_security_notices
        SET advisory_cve = p_cve, advisory_component = p_component,
            advisory_fixed_version = p_fixed_version,
            advisory_reviewed_at = CASE WHEN p_cve IS NOT NULL THEN now() END,
            updated_at = now()
        WHERE deployment_id = p_deployment_id
          AND (p_cve IS NOT NULL OR advisory_cve IS NOT NULL);

        IF FOUND THEN
            PERFORM admin_log(app_current_user_id(), 'DEPLOYMENT_SECURITY_ADVISORY_UPDATE',
                'deployment', p_deployment_id::text, jsonb_build_object('cve', p_cve));
        END IF;
    END IF;
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION admin_set_deployment_security_advisory(uuid, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_set_deployment_security_advisory(uuid, text, text, text, text) TO hosting_app;

CREATE FUNCTION claim_critical_security_mail()
RETURNS TABLE (owner_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
    DELETE FROM critical_security_mail_attempts WHERE attempted_at < now() - interval '14 days';

    RETURN QUERY
    WITH eligible AS (
        SELECT DISTINCT n.owner_id
        FROM deployment_security_notices n
        JOIN deployments d ON d.id = n.deployment_id AND d.user_id = n.owner_id
        JOIN services s ON s.id = d.service_id AND s.status <> 'TERMINATED'
        JOIN users u ON u.id = n.owner_id AND u.status = 'ACTIVE' AND u.email_verified
        LEFT JOIN critical_security_mail_attempts a ON a.owner_id = n.owner_id
        WHERE n.state <> 'RESOLVED'
          AND n.advisory_reviewed_at >= n.detected_at
          AND n.advisory_reviewed_at > now() - interval '7 days'
          AND (a.attempted_at IS NULL OR a.attempted_at <= now() - interval '24 hours')
          AND NOT EXISTS (
              SELECT 1 FROM auth_mail_suppressions m
              WHERE m.email_hash = encode(sha256(convert_to(lower(btrim(u.email)), 'UTF8')), 'hex')
          )
        ORDER BY n.owner_id
        LIMIT 20
    )
    INSERT INTO critical_security_mail_attempts AS attempts (owner_id, attempted_at)
    SELECT eligible.owner_id, now() FROM eligible
    ON CONFLICT ON CONSTRAINT critical_security_mail_attempts_pkey DO UPDATE
    SET attempted_at = EXCLUDED.attempted_at
    WHERE attempts.attempted_at <= EXCLUDED.attempted_at - interval '24 hours'
    RETURNING attempts.owner_id;
END;
$$;
REVOKE ALL ON FUNCTION claim_critical_security_mail() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_critical_security_mail() TO hosting_app;
