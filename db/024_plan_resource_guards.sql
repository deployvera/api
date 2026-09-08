-- 024 — Admin tarafından düzenlenen paket kaynakları için veritabanı sınırları.
-- Arayüzdeki min değerlerine güvenilmez; istek doğrudan API'ye de atılabilir.

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'plans_cpu_positive') THEN
        ALTER TABLE plans ADD CONSTRAINT plans_cpu_positive CHECK (cpu_limit IS NULL OR cpu_limit > 0);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'plans_memory_positive') THEN
        ALTER TABLE plans ADD CONSTRAINT plans_memory_positive CHECK (memory_mb IS NULL OR memory_mb > 0);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'plans_disk_positive') THEN
        ALTER TABLE plans ADD CONSTRAINT plans_disk_positive CHECK (disk_gb IS NULL OR disk_gb > 0);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'plans_app_quota_positive') THEN
        ALTER TABLE plans ADD CONSTRAINT plans_app_quota_positive CHECK (app_quota > 0);
    END IF;
END
$$;

CREATE OR REPLACE FUNCTION admin_update_plan(
    p_plan_id text,
    p_monthly_price numeric,
    p_yearly_price numeric,
    p_active boolean,
    p_cpu_limit numeric DEFAULT NULL,
    p_memory_mb integer DEFAULT NULL,
    p_disk_gb integer DEFAULT NULL,
    p_app_quota integer DEFAULT NULL
)
RETURNS plans
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    result plans;
BEGIN
    IF p_monthly_price < 0 OR p_yearly_price < 0 THEN
        RAISE EXCEPTION 'fiyat negatif olamaz';
    END IF;
    IF p_cpu_limit IS NOT NULL AND p_cpu_limit <= 0 THEN
        RAISE EXCEPTION 'cpu_limit sıfırdan büyük olmalı';
    END IF;
    IF p_memory_mb IS NOT NULL AND p_memory_mb <= 0 THEN
        RAISE EXCEPTION 'memory_mb sıfırdan büyük olmalı';
    END IF;
    IF p_disk_gb IS NOT NULL AND p_disk_gb <= 0 THEN
        RAISE EXCEPTION 'disk_gb sıfırdan büyük olmalı';
    END IF;
    IF p_app_quota IS NOT NULL AND p_app_quota < 1 THEN
        RAISE EXCEPTION 'app_quota en az 1 olmalı';
    END IF;

    UPDATE plans SET
        monthly_price = p_monthly_price,
        yearly_price  = p_yearly_price,
        active        = p_active,
        cpu_limit     = p_cpu_limit,
        memory_mb     = p_memory_mb,
        disk_gb       = p_disk_gb,
        app_quota     = COALESCE(p_app_quota, app_quota),
        updated_at    = NOW()
    WHERE id = p_plan_id
    RETURNING * INTO result;

    IF result.id IS NULL THEN
        RAISE EXCEPTION 'plan bulunamadı: %', p_plan_id;
    END IF;
    RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION admin_update_plan(text, numeric, numeric, boolean, numeric, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_update_plan(text, numeric, numeric, boolean, numeric, integer, integer, integer) TO hosting_app;
