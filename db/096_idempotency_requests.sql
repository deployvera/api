-- Persist request results so a client retry after a dropped response does not
-- create a second deployment or payment attempt.
CREATE TABLE IF NOT EXISTS idempotency_requests (
    user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    operation       TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    request_hash    TEXT NOT NULL,
    state           TEXT NOT NULL DEFAULT 'PROCESSING',
    response_status SMALLINT,
    response_body   JSONB,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at      TIMESTAMPTZ,
    PRIMARY KEY (user_id, operation, idempotency_key),
    CONSTRAINT idempotency_requests_state_check CHECK (state IN ('PROCESSING', 'COMPLETED', 'FAILED')),
    CONSTRAINT idempotency_requests_key_check CHECK (length(idempotency_key) BETWEEN 8 AND 128),
    CONSTRAINT idempotency_requests_response_check CHECK (
        (state = 'PROCESSING' AND response_status IS NULL AND response_body IS NULL) OR
        (state IN ('COMPLETED', 'FAILED') AND response_status IS NOT NULL AND response_body IS NOT NULL)
    )
);

ALTER TABLE idempotency_requests ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS idempotency_requests_self ON idempotency_requests;
CREATE POLICY idempotency_requests_self ON idempotency_requests
    FOR ALL TO hosting_app USING (user_id = app_current_user_id())
    WITH CHECK (user_id = app_current_user_id());
REVOKE ALL ON idempotency_requests FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON idempotency_requests TO hosting_app;
