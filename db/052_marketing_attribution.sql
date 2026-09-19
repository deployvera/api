-- First-touch campaign attribution and server-side funnel events.
-- No cookies, IP addresses, ad identifiers or sensitive profile fields are stored here.
CREATE TABLE IF NOT EXISTS marketing_attributions (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    source VARCHAR(200),
    medium VARCHAR(200),
    campaign VARCHAR(200),
    content VARCHAR(200),
    term VARCHAR(200),
    landing_path VARCHAR(500),
    captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS marketing_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    event_name TEXT NOT NULL CHECK (event_name IN (
        'signup_completed', 'trial_started', 'github_connected',
        'deployment_created', 'first_deploy_succeeded'
    )),
    entity_id UUID,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS marketing_events_once_idx
    ON marketing_events (user_id, event_name, COALESCE(entity_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE INDEX IF NOT EXISTS marketing_events_funnel_idx
    ON marketing_events (event_name, occurred_at DESC);

ALTER TABLE marketing_attributions ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON marketing_attributions, marketing_events FROM PUBLIC;

CREATE OR REPLACE FUNCTION marketing_capture_attribution(
    p_user_id uuid, p_source text, p_medium text, p_campaign text,
    p_content text, p_term text, p_landing_path text
) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
    INSERT INTO marketing_attributions (user_id, source, medium, campaign, content, term, landing_path)
    VALUES (
      p_user_id, NULLIF(left(trim(p_source), 200), ''), NULLIF(left(trim(p_medium), 200), ''),
      NULLIF(left(trim(p_campaign), 200), ''), NULLIF(left(trim(p_content), 200), ''),
      NULLIF(left(trim(p_term), 200), ''), NULLIF(left(trim(p_landing_path), 500), '')
    ) ON CONFLICT (user_id) DO NOTHING;
$$;

CREATE OR REPLACE FUNCTION marketing_record_event(p_user_id uuid, p_event_name text, p_entity_id uuid DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF p_event_name NOT IN ('signup_completed', 'trial_started', 'github_connected', 'deployment_created', 'first_deploy_succeeded') THEN
        RAISE EXCEPTION 'unsupported marketing event';
    END IF;
    INSERT INTO marketing_events (user_id, event_name, entity_id)
    VALUES (p_user_id, p_event_name, p_entity_id)
    ON CONFLICT DO NOTHING;
END;
$$;

REVOKE ALL ON FUNCTION marketing_capture_attribution(uuid, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION marketing_record_event(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION marketing_capture_attribution(uuid, text, text, text, text, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION marketing_record_event(uuid, text, uuid) TO hosting_app;
GRANT SELECT ON marketing_attributions, marketing_events TO hosting_app;
