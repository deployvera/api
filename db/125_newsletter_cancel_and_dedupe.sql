-- Campaigns can be cancelled and resumed; identical content is never mailed to
-- the same address twice, even from two campaign rows.
ALTER TABLE newsletter_campaigns DROP CONSTRAINT IF EXISTS newsletter_campaigns_status_check;
ALTER TABLE newsletter_campaigns
    ADD CONSTRAINT newsletter_campaigns_status_check
    CHECK (status IN ('DRAFT', 'SENDING', 'SENT', 'CANCELLED'));

-- A second send of identical content that started while an earlier one was
-- already running is a duplicate; stop it. The earlier one can be resumed and
-- will skip every address either campaign already reached.
UPDATE newsletter_campaigns c
SET status = 'CANCELLED', finished_at = now()
WHERE c.status = 'SENDING'
  AND EXISTS (
    SELECT 1 FROM newsletter_campaigns o
    WHERE o.id <> c.id AND o.kind = c.kind AND o.subjects = c.subjects AND o.bodies = c.bodies
      AND o.status IN ('SENDING', 'SENT') AND o.created_at < c.created_at
  );

CREATE INDEX IF NOT EXISTS newsletter_deliveries_email_idx ON newsletter_deliveries (email) WHERE status = 'SENT';
