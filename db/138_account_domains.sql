-- Hesap düzeyinde alan adları: müşteri ajans.com'u bir kez doğrular, projeleri
-- <etiket>.ajans.com olarak yayınlanır. Sözleşme: docs/CUSTOM_DOMAINS_DESIGN.md Part C.
--
-- Sahiplik kanıtı (TXT) hesap başınadır; alt alanlar projeye bağlanırken tekrar
-- istenmez. Aynı adı yalnız bir hesap DOĞRULANMIŞ olarak tutabilir; farklı
-- hesapların BEKLEYEN satırları bir arada durabilir.

CREATE TABLE IF NOT EXISTS account_domains (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    domain             text NOT NULL CHECK (
        domain = lower(domain) AND length(domain) <= 253
        AND domain ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$'
    ),
    status             text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'VERIFIED')),
    verification_token text NOT NULL,
    -- Yeni projelere otomatik <etiket>.<alan adı> atanır; kullanıcı başına en çok bir tane.
    auto_assign        boolean NOT NULL DEFAULT false,
    registration_id    uuid REFERENCES domain_registrations(id) ON DELETE SET NULL,
    wildcard_ready     boolean,
    wildcard_checked_at timestamptz,
    verified_at        timestamptz,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT account_domains_auto_assign_verified CHECK (NOT auto_assign OR status = 'VERIFIED')
);

CREATE UNIQUE INDEX IF NOT EXISTS account_domains_user_domain_key
    ON account_domains (user_id, lower(domain));
CREATE UNIQUE INDEX IF NOT EXISTS account_domains_verified_domain_key
    ON account_domains (lower(domain)) WHERE status = 'VERIFIED';
CREATE UNIQUE INDEX IF NOT EXISTS account_domains_user_default_key
    ON account_domains (user_id) WHERE auto_assign;

ALTER TABLE account_domains ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS account_domains_own ON account_domains;
CREATE POLICY account_domains_own ON account_domains
    FOR ALL TO hosting_app
    USING (user_id = app_current_user_id())
    WITH CHECK (user_id = app_current_user_id());

REVOKE ALL ON account_domains FROM PUBLIC, hosting_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON account_domains TO hosting_app;

-- RLS başka hesabın satırını göstermez; "bu ad başka bir hesapta doğrulanmış mı"
-- sorusu yalnız bu boolean ile cevaplanır (satır içeriği sızmaz).
CREATE OR REPLACE FUNCTION account_domain_verified_by_other(p_domain text)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1 FROM account_domains a
        WHERE lower(a.domain) = lower(p_domain)
          AND a.status = 'VERIFIED'
          AND a.user_id IS DISTINCT FROM app_current_user_id()
    );
$$;

REVOKE ALL ON FUNCTION account_domain_verified_by_other(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_domain_verified_by_other(text) TO hosting_app;
