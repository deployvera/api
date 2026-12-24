-- 089 enabled RLS without granting a usable API path. Keep raw rows private;
-- expose only the validated event writer, active-admin report and fixed retention cleanup.
CREATE OR REPLACE FUNCTION journey_record_event(
  p_id uuid, p_session_id uuid, p_user_id uuid, p_step text,
  p_state text, p_duration_ms integer, p_source text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_user_id IS NOT NULL AND p_source = 'browser' THEN
    UPDATE product_journey_events SET user_id = p_user_id
    WHERE session_id = p_session_id AND user_id IS NULL
      AND occurred_at > NOW() - INTERVAL '1 day';
  END IF;
  INSERT INTO product_journey_events (id, session_id, user_id, step, state, duration_ms, source)
  SELECT p_id, p_session_id, p_user_id, p_step, p_state, p_duration_ms, p_source
  WHERE p_source <> 'browser' OR (
    SELECT COUNT(*) FROM product_journey_events
    WHERE session_id = p_session_id AND occurred_at > NOW() - INTERVAL '1 day'
  ) < 500
  ON CONFLICT (id) DO NOTHING;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION journey_admin_report(p_admin_id uuid, p_since timestamptz)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF auth_user_role(p_admin_id) IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'active administrator required' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object(
    'counts', COALESCE((
      SELECT jsonb_agg(c) FROM (
        SELECT step,
          COUNT(DISTINCT COALESCE(user_id::text, session_id::text)) FILTER (WHERE state = 'entered')::int AS entered,
          COUNT(DISTINCT COALESCE(user_id::text, session_id::text)) FILTER (WHERE state = 'attempted')::int AS attempted,
          COUNT(DISTINCT COALESCE(user_id::text, session_id::text)) FILTER (WHERE state = 'completed')::int AS completed,
          COUNT(DISTINCT COALESCE(user_id::text, session_id::text)) FILTER (WHERE state = 'failed')::int AS failed
        FROM product_journey_events WHERE occurred_at >= p_since GROUP BY step
      ) c
    ), '[]'::jsonb),
    'durations', COALESCE((
      SELECT jsonb_agg(d) FROM (
        SELECT step, PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY duration_ms)::int AS median_duration_ms
        FROM product_journey_events
        WHERE occurred_at >= p_since AND state = 'left' AND duration_ms IS NOT NULL GROUP BY step
      ) d
    ), '[]'::jsonb),
    'stuck', COALESCE((
      SELECT jsonb_agg(s) FROM (
        SELECT * FROM (
        SELECT DISTINCT ON (e.user_id) e.user_id, e.step, e.state, e.occurred_at, u.email, u.name, u.surname
        FROM product_journey_events e JOIN users u ON u.id = e.user_id
        WHERE e.user_id IS NOT NULL AND e.occurred_at >= p_since
          AND COALESCE(u.role, 'user') <> 'admin'
          AND NOT EXISTS (SELECT 1 FROM product_journey_events activated
            WHERE activated.user_id = e.user_id AND activated.step = 'first_live_deploy' AND activated.state = 'completed')
        ORDER BY e.user_id, e.occurred_at DESC
        ) latest ORDER BY occurred_at ASC LIMIT 100
      ) s
    ), '[]'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION journey_prune_events() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  DELETE FROM product_journey_events WHERE occurred_at < NOW() - INTERVAL '180 days';
$$;

REVOKE ALL ON FUNCTION journey_record_event(uuid, uuid, uuid, text, text, integer, text),
  journey_admin_report(uuid, timestamptz), journey_prune_events() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION journey_record_event(uuid, uuid, uuid, text, text, integer, text),
  journey_admin_report(uuid, timestamptz), journey_prune_events() TO hosting_app;
