-- 168 — Onaya bağlı, birinci taraf ziyaretçi davranış olayları (sayfa süresi, scroll derinliği,
-- tıklama ısı haritası, kayıt hunisi). IP, kullanıcı kimliği, parmak izi, form içeriği ve serbest
-- metin SAKLANMAZ: yalnız olay türü, sayfa yolu, öğe kimliği (data-track / kısa seçici),
-- x/y yüzdesi, süre, kaynak ve rastgele oturum UUID'si tutulur. Saklama süresi 90 gündür.
-- Geri alma: DROP FUNCTION behavior_record_events(jsonb), behavior_admin_report(uuid, timestamptz, text, text),
-- behavior_prune_events(); DROP TABLE visitor_behavior_events; (veri kaybı yalnız bu tabloda).
-- Toplama, API'de VISITOR_BEHAVIOR_ENABLED=true olana kadar kapalıdır (politika onayı gerekir).

CREATE TABLE IF NOT EXISTS visitor_behavior_events (
    id UUID PRIMARY KEY,
    session_id UUID NOT NULL,
    event_type VARCHAR(16) NOT NULL CHECK (event_type IN ('page_view', 'page_leave', 'click', 'goal')),
    path VARCHAR(200) NOT NULL,
    element VARCHAR(80),
    x_pct SMALLINT CHECK (x_pct IS NULL OR x_pct BETWEEN 0 AND 100),
    y_pct SMALLINT CHECK (y_pct IS NULL OR y_pct BETWEEN 0 AND 100),
    depth_pct SMALLINT CHECK (depth_pct IS NULL OR depth_pct BETWEEN 0 AND 100),
    duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms BETWEEN 0 AND 3600000),
    device VARCHAR(8) NOT NULL DEFAULT 'desktop' CHECK (device IN ('mobile', 'tablet', 'desktop')),
    is_returning BOOLEAN NOT NULL DEFAULT FALSE,
    referrer_host VARCHAR(120),
    source VARCHAR(80),
    medium VARCHAR(80),
    campaign VARCHAR(120),
    lang VARCHAR(12),
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS visitor_behavior_events_time_idx ON visitor_behavior_events (occurred_at DESC);
CREATE INDEX IF NOT EXISTS visitor_behavior_events_session_idx ON visitor_behavior_events (session_id, occurred_at);
CREATE INDEX IF NOT EXISTS visitor_behavior_events_path_type_idx ON visitor_behavior_events (path, event_type, occurred_at DESC);

ALTER TABLE visitor_behavior_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON visitor_behavior_events FROM PUBLIC;

-- Ham satırlar özel kalır; yalnız doğrulanmış toplu yazıcı, yönetici raporu ve saklama temizliği açılır.
CREATE OR REPLACE FUNCTION behavior_record_events(p_events jsonb) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_session uuid;
  v_count integer;
  v_inserted integer;
BEGIN
  IF jsonb_typeof(p_events) <> 'array' OR jsonb_array_length(p_events) = 0 OR jsonb_array_length(p_events) > 50 THEN
    RETURN 0;
  END IF;
  v_session := (p_events -> 0 ->> 'session_id')::uuid;
  SELECT COUNT(*) INTO v_count FROM visitor_behavior_events
  WHERE session_id = v_session AND occurred_at > NOW() - INTERVAL '1 day';
  IF v_count >= 600 THEN RETURN 0; END IF;
  INSERT INTO visitor_behavior_events (
    id, session_id, event_type, path, element, x_pct, y_pct, depth_pct, duration_ms,
    device, is_returning, referrer_host, source, medium, campaign, lang
  )
  SELECT e.id, e.session_id, e.event_type, e.path, e.element, e.x_pct, e.y_pct, e.depth_pct, e.duration_ms,
         e.device, COALESCE(e.is_returning, FALSE), e.referrer_host, e.source, e.medium, e.campaign, e.lang
  FROM jsonb_to_recordset(p_events) AS e(
    id uuid, session_id uuid, event_type text, path text, element text, x_pct smallint, y_pct smallint,
    depth_pct smallint, duration_ms integer, device text, is_returning boolean, referrer_host text,
    source text, medium text, campaign text, lang text
  )
  WHERE e.session_id = v_session
  ON CONFLICT (id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN v_inserted;
END;
$$;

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
      GROUP BY 1, 2) t), '[]'::jsonb) END
  ) INTO v_result;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION behavior_prune_events() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  DELETE FROM visitor_behavior_events WHERE occurred_at < NOW() - INTERVAL '90 days';
$$;

REVOKE ALL ON FUNCTION behavior_record_events(jsonb), behavior_admin_report(uuid, timestamptz, text, text),
  behavior_prune_events() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION behavior_record_events(jsonb), behavior_admin_report(uuid, timestamptz, text, text),
  behavior_prune_events() TO hosting_app;
