-- Double opt-in for newsletter subscriptions.
--
-- Bots were subscribing other people's real mailboxes (footer form and the
-- registration checkbox wrote ACTIVE without proving mailbox ownership), so a
-- campaign produced SES bounces and spam complaints. From now on a subscription
-- is PENDING until the mailbox owner confirms it, and campaigns only reach
-- rows that carry a confirmation timestamp.

ALTER TABLE newsletter_subscribers
  ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;

ALTER TABLE newsletter_subscribers DROP CONSTRAINT IF EXISTS newsletter_subscribers_status_check;
ALTER TABLE newsletter_subscribers
  ADD CONSTRAINT newsletter_subscribers_status_check
  CHECK (status IN ('ACTIVE', 'PENDING', 'UNSUBSCRIBED'));
-- New rows start unconfirmed unless a code path proves ownership explicitly.
ALTER TABLE newsletter_subscribers ALTER COLUMN status SET DEFAULT 'PENDING';

-- Clean-up of existing data.
-- 1) Keep ACTIVE only where the mailbox owner is already proven: the address
--    belongs to a user whose e-mail was verified by OTP. consented_at becomes
--    the confirmation time.
UPDATE newsletter_subscribers s
SET confirmed_at = s.consented_at, updated_at = NOW()
WHERE s.status = 'ACTIVE'
  AND s.confirmed_at IS NULL
  AND EXISTS (
    SELECT 1 FROM users u
    WHERE lower(u.email::text) = lower(s.email) AND u.email_verified IS TRUE
  );

-- 2) Every other ACTIVE subscriber (footer sign-ups and registrations that
--    never verified their address) is unproven and may be a bot victim:
--    move to PENDING so later campaigns cannot reach them. They become ACTIVE
--    only after confirming through the new link.
UPDATE newsletter_subscribers
SET status = 'PENDING', updated_at = NOW()
WHERE status = 'ACTIVE' AND confirmed_at IS NULL;

-- Campaign audience: subscribers must be ACTIVE *and* confirmed. Signature and
-- grants are unchanged; verified users (NOTICE) and opt-out handling as before.
CREATE OR REPLACE FUNCTION admin_newsletter_audience(p_kind text)
RETURNS TABLE (email text, language text, source text)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
    WITH subscribers AS (
        SELECT lower(s.email) AS email, s.language, 'SUBSCRIBER'::text AS source
        FROM newsletter_subscribers s
        WHERE s.status = 'ACTIVE' AND s.confirmed_at IS NOT NULL
    ), people AS (
        SELECT lower(u.email::text) AS email,
               COALESCE(
                   u.preferred_language,
                   CASE
                       WHEN lower(u.country) IN ('türkiye', 'turkiye', 'turkey', 'tr', 'türkei', 'turquie', 'turki') THEN 'tr'
                       WHEN lower(u.country) IN ('almanya', 'germany', 'deutschland', 'de', 'allemagne', 'österreich', 'austria', 'schweiz', 'switzerland') THEN 'de'
                       WHEN lower(u.country) IN ('fransa', 'france', 'fr') THEN 'fr'
                       WHEN lower(u.country) IN ('çin', 'china', 'cn', '中国') THEN 'zh'
                       WHEN u.country IS NOT NULL AND btrim(u.country) <> '' THEN 'en'
                       ELSE 'tr'
                   END
               ) AS language,
               'USER'::text AS source
        FROM users u
        WHERE p_kind = 'NOTICE' AND u.status = 'ACTIVE' AND u.email_verified
    ), merged AS (
        SELECT * FROM subscribers
        UNION ALL
        SELECT * FROM people
    )
    SELECT DISTINCT ON (m.email) m.email, m.language, m.source
    FROM merged m
    WHERE p_kind IN ('MARKETING', 'NOTICE')
      AND NOT EXISTS (SELECT 1 FROM newsletter_opt_outs o WHERE o.email = m.email)
      AND NOT EXISTS (SELECT 1 FROM newsletter_subscribers s WHERE lower(s.email) = m.email AND s.status = 'UNSUBSCRIBED')
    ORDER BY m.email, (m.source = 'SUBSCRIBER') DESC;
$$;
REVOKE ALL ON FUNCTION admin_newsletter_audience(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_newsletter_audience(text) TO hosting_app;
