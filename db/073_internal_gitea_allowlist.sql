-- Yalnız tanımlı müşteri e-postaları Internal'nın kurum içi Gitea adresini
-- normal public-repository alanından kullanabilir.
CREATE TABLE IF NOT EXISTS internal_gitea_allowlist (
  email TEXT PRIMARY KEY,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (length(trim(email)) BETWEEN 3 AND 255),
  CHECK (position('@' IN email) > 1)
);

ALTER TABLE internal_gitea_allowlist ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION internal_gitea_user_allowed(target_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM internal_gitea_allowlist allowlist
    JOIN users ON lower(users.email) = lower(allowlist.email)
    WHERE users.id = target_user_id
      AND allowlist.enabled
  );
$$;

REVOKE ALL ON internal_gitea_allowlist FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_gitea_user_allowed(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION internal_gitea_user_allowed(UUID) TO hosting_app;
