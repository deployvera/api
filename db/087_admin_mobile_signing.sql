-- Bind mobile administrator writes to a biometric-gated device key.
-- Existing devices deliberately remain NULL and must be paired again before
-- authorizing a write; silently registering a key with a bearer token would
-- preserve the token-spoofing weakness this migration removes.
ALTER TABLE admin_mobile_devices ADD COLUMN IF NOT EXISTS public_key_pem text;
ALTER TABLE admin_mobile_devices ADD COLUMN IF NOT EXISTS signing_key_created_at timestamptz;
ALTER TABLE admin_mobile_devices ADD COLUMN IF NOT EXISTS legacy_authorize_until timestamptz;

-- Give the currently installed APK a short rollout window. The new app asks
-- for a fresh pairing immediately; this deadline prevents the bearer-only
-- fallback from becoming permanent if the device is not upgraded.
UPDATE admin_mobile_devices
SET legacy_authorize_until = now() + interval '7 days'
WHERE public_key_pem IS NULL AND revoked_at IS NULL AND legacy_authorize_until IS NULL;
