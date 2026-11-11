-- One personal onboarding note per account, sent by the server job only when
-- the account is still empty some minutes after email verification. A row is
-- written at the verification moment and only while the feature is enabled, so
-- accounts verified earlier never receive it. Server-only: the app role reaches
-- the table through the SECURITY DEFINER functions below.
CREATE TABLE onboarding_nudges (
    user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    verified_at timestamptz NOT NULL DEFAULT now(),
    attempted_at timestamptz,
    outcome text CHECK (outcome IN (
        'CLAIMED', 'SENT', 'FAILED',
        'SKIPPED_ACTIVE', 'SKIPPED_INACTIVE', 'SKIPPED_SUPPRESSED', 'SKIPPED_STALE'
    )),
    CONSTRAINT onboarding_nudge_outcome_with_attempt CHECK ((attempted_at IS NULL) = (outcome IS NULL))
);
CREATE INDEX onboarding_nudges_pending ON onboarding_nudges (verified_at) WHERE attempted_at IS NULL;
REVOKE ALL ON onboarding_nudges FROM PUBLIC, hosting_app;

-- These functions are for server jobs only. A request that carries a tenant
-- context (app.user_id) must never reach other accounts' addresses through them.
CREATE FUNCTION onboarding_nudge_enqueue(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'ONBOARDING_NUDGE_SERVER_ONLY';
    END IF;
    INSERT INTO onboarding_nudges (user_id)
    SELECT u.id FROM users u
    WHERE u.id = p_user_id AND u.status = 'ACTIVE' AND u.email_verified AND u.role IS DISTINCT FROM 'admin'
      AND u.updated_at > now() - interval '10 minutes'
    ON CONFLICT (user_id) DO NOTHING;
END;
$$;
REVOKE ALL ON FUNCTION onboarding_nudge_enqueue(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION onboarding_nudge_enqueue(uuid) TO hosting_app;

CREATE FUNCTION claim_onboarding_nudges(p_delay_minutes integer)
RETURNS TABLE (recipient_id uuid, recipient_email text, recipient_name text, recipient_language text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'ONBOARDING_NUDGE_SERVER_ONLY';
    END IF;
    IF p_delay_minutes IS NULL OR p_delay_minutes < 5 OR p_delay_minutes > 1440 THEN
        RAISE EXCEPTION 'INVALID_ONBOARDING_NUDGE_DELAY';
    END IF;

    DELETE FROM onboarding_nudges WHERE verified_at < now() - interval '90 days';

    -- A note that arrives a day late no longer reads as a welcome; never send it.
    UPDATE onboarding_nudges SET attempted_at = now(), outcome = 'SKIPPED_STALE'
    WHERE attempted_at IS NULL AND verified_at < now() - interval '24 hours';

    RETURN QUERY
    WITH due AS (
        SELECT n.user_id FROM onboarding_nudges n
        WHERE n.attempted_at IS NULL
          AND n.verified_at <= now() - make_interval(mins => p_delay_minutes)
        ORDER BY n.verified_at
        LIMIT 20
        FOR UPDATE SKIP LOCKED
    ), judged AS (
        SELECT u.id, u.email::text AS email, u.name::text AS name, u.preferred_language,
            CASE
                WHEN u.status <> 'ACTIVE' OR u.email_verified IS NOT TRUE THEN 'SKIPPED_INACTIVE'
                WHEN EXISTS (SELECT 1 FROM services s WHERE s.user_id = u.id)
                  OR EXISTS (SELECT 1 FROM deployments d WHERE d.user_id = u.id) THEN 'SKIPPED_ACTIVE'
                WHEN EXISTS (
                    SELECT 1 FROM auth_mail_suppressions m
                    WHERE m.email_hash = encode(sha256(convert_to(lower(btrim(u.email)), 'UTF8')), 'hex')
                ) OR EXISTS (
                    SELECT 1 FROM newsletter_opt_outs o WHERE o.email = lower(btrim(u.email))
                ) THEN 'SKIPPED_SUPPRESSED'
                ELSE 'CLAIMED'
            END AS verdict
        FROM due JOIN users u ON u.id = due.user_id
    ), marked AS (
        UPDATE onboarding_nudges n SET attempted_at = now(), outcome = judged.verdict
        FROM judged WHERE n.user_id = judged.id
        RETURNING n.user_id
    )
    SELECT judged.id, judged.email, judged.name, judged.preferred_language
    FROM judged JOIN marked ON marked.user_id = judged.id
    WHERE judged.verdict = 'CLAIMED';
END;
$$;
REVOKE ALL ON FUNCTION claim_onboarding_nudges(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_onboarding_nudges(integer) TO hosting_app;

CREATE FUNCTION record_onboarding_nudge_result(p_user_id uuid, p_outcome text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'ONBOARDING_NUDGE_SERVER_ONLY';
    END IF;
    IF p_outcome NOT IN ('SENT', 'FAILED') THEN
        RAISE EXCEPTION 'INVALID_ONBOARDING_NUDGE_OUTCOME';
    END IF;
    UPDATE onboarding_nudges SET outcome = p_outcome
    WHERE user_id = p_user_id AND outcome = 'CLAIMED';
END;
$$;
REVOKE ALL ON FUNCTION record_onboarding_nudge_result(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_onboarding_nudge_result(uuid, text) TO hosting_app;
