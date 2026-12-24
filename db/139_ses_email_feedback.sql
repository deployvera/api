-- SNS/SES delivery evidence and global sender suppression. Recipient addresses
-- are normalized and SHA-256 hashed by the API; no message body, subject, OTP,
-- reset URL, full provider payload, or raw SMTP diagnostic is retained.
BEGIN;

CREATE TABLE IF NOT EXISTS email_delivery_events (
    event_type TEXT NOT NULL CHECK (event_type IN ('Bounce', 'Complaint', 'Delivery')),
    ses_message_id TEXT NOT NULL CHECK (length(ses_message_id) BETWEEN 1 AND 256),
    recipient_hash TEXT NOT NULL CHECK (recipient_hash ~ '^[a-f0-9]{64}$'),
    provider_feedback_id TEXT NOT NULL CHECK (length(provider_feedback_id) <= 256),
    sns_message_id TEXT NOT NULL CHECK (length(sns_message_id) BETWEEN 1 AND 128),
    happened_at TIMESTAMPTZ NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    bounce_type TEXT CHECK (bounce_type IN ('Permanent', 'Transient', 'Undetermined')),
    subtype TEXT CHECK (length(subtype) <= 64),
    smtp_status TEXT CHECK (smtp_status ~ '^[245]\.[0-9]{1,3}\.[0-9]{1,3}$'),
    PRIMARY KEY (event_type, ses_message_id, recipient_hash, provider_feedback_id)
);
CREATE INDEX IF NOT EXISTS email_delivery_events_received_at_idx ON email_delivery_events (received_at);

CREATE TABLE IF NOT EXISTS email_suppressions (
    recipient_hash TEXT PRIMARY KEY CHECK (recipient_hash ~ '^[a-f0-9]{64}$'),
    reason TEXT NOT NULL CHECK (reason IN ('HARD_BOUNCE', 'COMPLAINT')),
    happened_at TIMESTAMPTZ NOT NULL,
    last_event_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Server-side operational tables, intentionally independent of tenant RLS:
-- OTP/reset/admin mail must be checked before a user session exists. No HTTP
-- endpoint exposes these tables. Restore from suppression is owner-only.
REVOKE ALL ON email_delivery_events, email_suppressions FROM PUBLIC;
GRANT SELECT, INSERT ON email_delivery_events TO hosting_app;
GRANT SELECT, INSERT, UPDATE ON email_suppressions TO hosting_app;

COMMIT;
