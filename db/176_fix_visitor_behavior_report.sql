-- 176 — /admin/visitor-behavior 500 (BEHAVIOR_REPORT_FAILED) düzeltmesi. Kök neden: API, rapor sonrası
-- product_journey_events tablosunu hosting_app rolüyle doğrudan sorguluyordu; tabloda hosting_app'e SELECT
-- yetkisi yoktur (ham satırlar yalnız SECURITY DEFINER fonksiyonlarla okunur). İlk-yayın sayısı artık
-- behavior_admin_report içinde (SECURITY DEFINER) hesaplanır. 172 değiştirilmez (checksum); idempotent.

CREATE OR REPLACE FUNCTION behavior_admin_report(p_admin_id uuid, p_since timestamptz, p_path text DEFAULT NULL, p_device text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_result jsonb;
BEGIN
  IF auth_user_role(p_admin_id) IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'active administrator required' USING ERRCODE = '42501';
  END IF;
  WITH ev AS (
    SELECT * FROM visitor_behavior_events WHERE occurred_at >= p_since
  ),
  sess AS (
    SELECT session_id,
           bool_or(is_returning) AS is_ret,
           bool_or(event_type = 'page_view' AND path ~ '^/(tr|en|de|fr|zh)?/?$') AS saw_landing,
           bool_or(event_type = 'page_view' AND path = '/register') AS saw_register,
           bool_or(event_type = 'goal' AND element = 'signup_completed') AS signed_up
    FROM ev GROUP BY session_id
  )
  SELECT jsonb_build_object(
    'totals', jsonb_build_object(
      'pageViews', (SELECT COUNT(*) FROM ev WHERE event_type = 'page_view'),
      'sessions', (SELECT COUNT(*) FROM sess),
      'newSessions', (SELECT COUNT(*) FROM sess WHERE NOT is_ret),
      'returningSessions', (SELECT COUNT(*) FROM sess WHERE is_ret)
    ),
    'funnel', jsonb_build_object(
      'landing', (SELECT COUNT(*) FROM sess WHERE saw_landing),
      'register', (SELECT COUNT(*) FROM sess WHERE saw_register),
      'signedUp', (SELECT COUNT(*) FROM sess WHERE signed_up)
    ),
    'topPages', COALESCE((SELECT jsonb_agg(t) FROM (
      SELECT path, COUNT(*) FILTER (WHERE event_type = 'page_view')::int AS views,
             COUNT(DISTINCT session_id)::int AS sessions,
             ROUND(AVG(duration_ms) FILTER (WHERE event_type = 'page_leave'))::int AS avg_duration_ms,
             ROUND(AVG(depth_pct) FILTER (WHERE event_type = 'page_leave'))::int AS avg_scroll_pct
      FROM ev WHERE event_type IN ('page_view', 'page_leave') GROUP BY path
      ORDER BY views DESC NULLS LAST LIMIT 30) t), '[]'::jsonb),
    'topSources', COALESCE((SELECT jsonb_agg(t) FROM (
      SELECT COALESCE(source, 'direct') AS source, COALESCE(medium, 'none') AS medium, COUNT(DISTINCT session_id)::int AS sessions
      FROM ev WHERE event_type = 'page_view' GROUP BY 1, 2 ORDER BY sessions DESC LIMIT 20) t), '[]'::jsonb),
    'topElements', COALESCE((SELECT jsonb_agg(t) FROM (
      SELECT element, path, COUNT(*)::int AS clicks, COUNT(DISTINCT session_id)::int AS sessions
      FROM ev WHERE event_type = 'click' AND element IS NOT NULL GROUP BY element, path ORDER BY clicks DESC LIMIT 30) t), '[]'::jsonb),
    'clickedBeforeSignup', COALESCE((SELECT jsonb_agg(t) FROM (
      SELECT c.element, COUNT(DISTINCT c.session_id)::int AS sessions
      FROM ev c JOIN sess s ON s.session_id = c.session_id AND s.signed_up
      WHERE c.event_type = 'click' AND c.element IS NOT NULL GROUP BY c.element ORDER BY sessions DESC LIMIT 15) t), '[]'::jsonb),
    'heatPaths', COALESCE((SELECT jsonb_agg(t) FROM (
      SELECT path, COUNT(*)::int AS clicks FROM ev WHERE event_type = 'click' AND x_pct IS NOT NULL
      GROUP BY path ORDER BY clicks DESC LIMIT 30) t), '[]'::jsonb),
    'heat', CASE WHEN p_path IS NULL THEN '[]'::jsonb ELSE COALESCE((SELECT jsonb_agg(t) FROM (
      SELECT (x_pct / 2) * 2 AS x, (y_pct / 2) * 2 AS y, COUNT(*)::int AS n
      FROM ev WHERE event_type = 'click' AND path = p_path AND x_pct IS NOT NULL AND y_pct IS NOT NULL
        AND (p_device IS NULL OR device = p_device)
      GROUP BY 1, 2) t), '[]'::jsonb) END,
    'firstDeploys', (SELECT COUNT(DISTINCT COALESCE(j.user_id::text, j.session_id::text))::int
      FROM product_journey_events j
      WHERE j.step = 'first_live_deploy' AND j.state = 'completed' AND j.occurred_at >= p_since)
  ) INTO v_result;
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION behavior_admin_report(uuid, timestamptz, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION behavior_admin_report(uuid, timestamptz, text, text) TO hosting_app;
