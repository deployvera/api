-- Açılış özeti, biyometrik korumalı yönetim anahtarından ayrı ve salt okunur.
ALTER TABLE admin_mobile_devices ADD COLUMN IF NOT EXISTS dashboard_token_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS admin_mobile_devices_dashboard_token_idx
  ON admin_mobile_devices (dashboard_token_hash) WHERE dashboard_token_hash IS NOT NULL;
