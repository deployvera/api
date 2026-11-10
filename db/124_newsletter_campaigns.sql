-- Localized newsletter / announcement campaigns.
--
-- kind MARKETING : promotional; only people with a recorded opt-in
--                  (newsletter_subscribers, status ACTIVE).
-- kind NOTICE    : non-promotional special-day or service messages; opt-in
--                  subscribers plus ACTIVE, e-mail-verified accounts.
-- Every send honours newsletter_opt_outs and UNSUBSCRIBED subscribers.

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS preferred_language text
    CHECK (preferred_language IN ('tr', 'en', 'zh', 'de', 'fr'));

CREATE TABLE IF NOT EXISTS newsletter_opt_outs (
    email text PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS newsletter_campaigns (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    kind text NOT NULL CHECK (kind IN ('MARKETING', 'NOTICE')),
    subjects jsonb NOT NULL,
    bodies jsonb NOT NULL,
    status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'SENDING', 'SENT')),
    created_by uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    finished_at timestamptz,
    CHECK (jsonb_typeof(subjects) = 'object' AND jsonb_typeof(bodies) = 'object')
);

CREATE TABLE IF NOT EXISTS newsletter_deliveries (
    campaign_id uuid NOT NULL REFERENCES newsletter_campaigns(id) ON DELETE CASCADE,
    email text NOT NULL,
    language text NOT NULL CHECK (language IN ('tr', 'en', 'zh', 'de', 'fr')),
    source text NOT NULL CHECK (source IN ('SUBSCRIBER', 'USER')),
    status text NOT NULL CHECK (status IN ('SENT', 'FAILED')),
    error text,
    sent_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (campaign_id, email)
);

-- Only the API role talks to these; no tenant can read them (no RLS policies
-- are granted to anyone else and users never receive direct table access).
REVOKE ALL ON newsletter_opt_outs, newsletter_campaigns, newsletter_deliveries FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON newsletter_opt_outs, newsletter_campaigns, newsletter_deliveries TO hosting_app;

-- users is protected by row level security, so the audience is resolved by a
-- SECURITY DEFINER function that exposes only address + language.
CREATE OR REPLACE FUNCTION admin_newsletter_audience(p_kind text)
RETURNS TABLE (email text, language text, source text)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
    WITH subscribers AS (
        SELECT lower(s.email) AS email, s.language, 'SUBSCRIBER'::text AS source
        FROM newsletter_subscribers s
        WHERE s.status = 'ACTIVE'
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

-- One call both opts the address out of every future send and marks the
-- opt-in subscription as unsubscribed.
CREATE OR REPLACE FUNCTION newsletter_unsubscribe(p_email text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    INSERT INTO newsletter_opt_outs (email) VALUES (lower(btrim(p_email)))
    ON CONFLICT (email) DO NOTHING;
    UPDATE newsletter_subscribers
    SET status = 'UNSUBSCRIBED', unsubscribed_at = now(), updated_at = now()
    WHERE lower(email) = lower(btrim(p_email)) AND status <> 'UNSUBSCRIBED';
END;
$$;
REVOKE ALL ON FUNCTION newsletter_unsubscribe(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION newsletter_unsubscribe(text) TO hosting_app;

-- Remembers the site language chosen at registration so later announcements
-- reach the person in their own language.
CREATE OR REPLACE FUNCTION set_user_preferred_language(p_user_id uuid, p_language text)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
    UPDATE users SET preferred_language = p_language
    WHERE id = p_user_id AND preferred_language IS NULL AND p_language IN ('tr', 'en', 'zh', 'de', 'fr');
$$;
REVOKE ALL ON FUNCTION set_user_preferred_language(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION set_user_preferred_language(uuid, text) TO hosting_app;
