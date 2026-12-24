-- 089 — İzinli, birinci taraf ürün yolculuğu ölçümü.
-- Serbest olay adı / payload saklanmaz; hassas form içeriğinin telemetriye
-- karışmaması için aşama ve durum sözlükleri şemada sabittir.

CREATE TABLE IF NOT EXISTS product_journey_events (
    id UUID PRIMARY KEY,
    session_id UUID NOT NULL,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    step VARCHAR(40) NOT NULL CHECK (step IN (
        'landing', 'pricing', 'registration', 'registration_submit',
        'email_verification', 'sign_in', 'dashboard', 'profile', 'order',
        'plan_selection', 'service_creation', 'invoice', 'payment',
        'source_connection', 'repository_selection', 'deployment_setup',
        'deployment_creation', 'build_start', 'first_live_deploy', 'return_visit'
    )),
    state VARCHAR(16) NOT NULL CHECK (state IN (
        'entered', 'attempted', 'completed', 'failed', 'left'
    )),
    duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms BETWEEN 0 AND 3600000),
    source VARCHAR(16) NOT NULL DEFAULT 'browser' CHECK (source IN ('browser', 'server')),
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS product_journey_events_time_idx
    ON product_journey_events (occurred_at DESC);
CREATE INDEX IF NOT EXISTS product_journey_events_user_time_idx
    ON product_journey_events (user_id, occurred_at DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS product_journey_events_session_time_idx
    ON product_journey_events (session_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS product_journey_events_step_state_time_idx
    ON product_journey_events (step, state, occurred_at DESC);

ALTER TABLE product_journey_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON product_journey_events FROM PUBLIC;

