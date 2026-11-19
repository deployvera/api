-- Aggregate first-touch source and account activation without exposing customer identifiers.
CREATE OR REPLACE FUNCTION admin_marketing_attribution_report(p_admin_id uuid, p_since timestamptz)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF auth_user_role(p_admin_id) IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'active administrator required' USING ERRCODE = '42501';
  END IF;
  RETURN (
    WITH cohort AS (
      SELECT u.id, u.created_at, a.source, a.medium, a.campaign
      FROM users u
      LEFT JOIN marketing_attributions a ON a.user_id = u.id
      WHERE u.created_at >= p_since AND u.role <> 'admin'
    ), channels AS (
      SELECT COALESCE(NULLIF(source, ''), '(direct/unknown)') AS source,
        COALESCE(NULLIF(medium, ''), '(none)') AS medium,
        COALESCE(NULLIF(campaign, ''), '(none)') AS campaign,
        COUNT(*)::integer AS registrations,
        COUNT(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM marketing_events e WHERE e.user_id = cohort.id
            AND e.event_name = 'signup_completed' AND e.occurred_at >= cohort.created_at
        ))::integer AS verified,
        COUNT(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM marketing_events e WHERE e.user_id = cohort.id
            AND e.event_name = 'github_connected' AND e.occurred_at >= cohort.created_at
        ))::integer AS connected_github,
        COUNT(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM marketing_events e WHERE e.user_id = cohort.id
            AND e.event_name = 'deployment_created' AND e.occurred_at >= cohort.created_at
        ))::integer AS created_project,
        COUNT(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM marketing_events e WHERE e.user_id = cohort.id
            AND e.event_name = 'first_deploy_succeeded' AND e.occurred_at >= cohort.created_at
        ))::integer AS first_live_deploy
      FROM cohort GROUP BY 1, 2, 3 ORDER BY registrations DESC LIMIT 50
    )
    SELECT jsonb_build_object(
      'since', p_since,
      'registrations', (SELECT count(*)::integer FROM cohort),
      'verified', (SELECT count(*)::integer FROM marketing_events e JOIN cohort c ON c.id=e.user_id
        WHERE e.event_name='signup_completed' AND e.occurred_at >= c.created_at),
      'channels', COALESCE((SELECT jsonb_agg(channels) FROM channels), '[]'::jsonb)
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION admin_marketing_attribution_report(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_marketing_attribution_report(uuid, timestamptz) TO hosting_app;

-- Voluntary, anonymous signup-friction survey: fixed categories only, no free text or IP.
CREATE TABLE product_registration_feedback (
  id uuid PRIMARY KEY,
  reason text NOT NULL CHECK (reason IN (
    'price', 'unclear', 'trust', 'missing_feature', 'technical', 'not_ready', 'other'
  )),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX product_registration_feedback_created ON product_registration_feedback(created_at DESC);
ALTER TABLE product_registration_feedback ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON product_registration_feedback FROM PUBLIC;

CREATE OR REPLACE FUNCTION product_record_registration_feedback(p_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_reason NOT IN ('price', 'unclear', 'trust', 'missing_feature', 'technical', 'not_ready', 'other') THEN
    RAISE EXCEPTION 'invalid registration feedback reason';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('registration-feedback', 0));
  IF (SELECT count(*) FROM product_registration_feedback WHERE created_at >= now() - interval '1 day') >= 5000 THEN
    RETURN;
  END IF;
  INSERT INTO product_registration_feedback(id, reason) VALUES (p_id, p_reason)
    ON CONFLICT (id) DO NOTHING;
END;
$$;

CREATE OR REPLACE FUNCTION admin_registration_feedback_report(p_admin_id uuid, p_since timestamptz)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF auth_user_role(p_admin_id) IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'active administrator required' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object(
    'total', (SELECT count(*)::integer FROM product_registration_feedback WHERE created_at >= p_since),
    'reasons', COALESCE((SELECT jsonb_agg(x ORDER BY x.count DESC) FROM (
      SELECT reason, count(*)::integer AS count
      FROM product_registration_feedback WHERE created_at >= p_since GROUP BY reason
    ) x), '[]'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION journey_prune_events() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  DELETE FROM product_journey_events WHERE occurred_at < now() - interval '180 days';
  DELETE FROM product_registration_feedback WHERE created_at < now() - interval '180 days';
END;
$$;

REVOKE ALL ON FUNCTION product_record_registration_feedback(uuid, text),
  admin_registration_feedback_report(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION product_record_registration_feedback(uuid, text),
  admin_registration_feedback_report(uuid, timestamptz) TO hosting_app;
