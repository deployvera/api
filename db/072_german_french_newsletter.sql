-- New UI locales must also be accepted when a visitor subscribes.
ALTER TABLE newsletter_subscribers DROP CONSTRAINT IF EXISTS newsletter_subscribers_language_check;
ALTER TABLE newsletter_subscribers ADD CONSTRAINT newsletter_subscribers_language_check CHECK (language IN ('tr', 'en', 'zh', 'de', 'fr'));
