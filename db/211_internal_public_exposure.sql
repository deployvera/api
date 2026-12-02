-- 211 — Örnek Workspace: uygulamanın dış ağa (internete) açılması. Yalnız INTERNAL_MODE=true kurulumunda,
-- yalnız yöneticiler tarafından yazılır; diğer kurulumlarda sütunlar NULL kalır, davranış değişmez.
-- Geri alma: DROP FUNCTION admin_list_public_apps(); DROP INDEX deployments_public_domain_lower_key;
-- sonra üç sütun silinir (veri yalnız bu özelliğe aittir).

ALTER TABLE deployments ADD COLUMN IF NOT EXISTS public_domain text;
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS public_exposed_at timestamptz;
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS public_exposed_by uuid REFERENCES users(id) ON DELETE SET NULL;

-- Tam ana bilgisayar adı (ör. erp.app.acme.example), küçük harf; iki uygulama aynı adı alamaz.
CREATE UNIQUE INDEX IF NOT EXISTS deployments_public_domain_lower_key
    ON deployments (lower(public_domain))
    WHERE public_domain IS NOT NULL;

-- Yönetici listesi RLS'i aşmak zorunda (tüm sahipler); denetim kapısı API'de (requireAdminUnlocked).
CREATE OR REPLACE FUNCTION admin_list_public_apps()
RETURNS TABLE (
    id uuid, name text, owner_id uuid, owner_email text,
    internal_url text, public_domain text,
    public_exposed_at timestamptz, public_exposed_by uuid, exposed_by_email text, status text
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT d.id, d.name::text, s.user_id, u.email::text,
           d.domain::text, d.public_domain::text,
           d.public_exposed_at, d.public_exposed_by, a.email::text, d.status::text
    FROM deployments d
    JOIN services s ON s.id = d.service_id
    JOIN users u ON u.id = s.user_id
    LEFT JOIN users a ON a.id = d.public_exposed_by
    WHERE d.public_domain IS NOT NULL
    ORDER BY d.public_exposed_at DESC NULLS LAST, d.public_domain;
$$;

REVOKE ALL ON FUNCTION admin_list_public_apps() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_list_public_apps() TO hosting_app;

-- Çakışma önerisi için: verilen adaylardan hangileri (başka sahiplerde de) dolu. Yalnız ad döner, sahip bilgisi değil.
CREATE OR REPLACE FUNCTION public_domains_taken(p_hosts text[])
RETURNS TABLE (host text)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT lower(d.public_domain)::text FROM deployments d WHERE lower(d.public_domain) = ANY(p_hosts);
$$;

REVOKE ALL ON FUNCTION public_domains_taken(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public_domains_taken(text[]) TO hosting_app;
