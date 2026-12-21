-- 262 — Çalışma zamanı seçici: bir dağıtım Coolify'da mı yoksa kendi motorumuzda (engine) mı çalışır.
-- Need: Coolify'ın yerine motoru koyuyoruz; geçiş proje proje, elle ve geri alınabilir olmalı. Otomatik hiçbir şey geçmez.
-- Design: deployments.runtime ('COOLIFY' varsayılan, 'ENGINE') + engine_workload_id (motordaki iş yükü, benzersiz). Mevcut satırlar COOLIFY kalır.
--   Yazma yolu yalnız yönetici ucu (POST /admin/deployments/:id/runtime); müşteri uçları bu sütunlara yazmaz. ENGINE'e geçiş trafiği taşımaz (hosts boş, replicas 0).
-- Push yolu yalnız Coolify uygulama kimliğini bilir: deployment_runtime_lookup(uuid) o kimlikten (user_id, runtime, workload) döndürür; yalnız SELECT, sır dönmez, yalnız sunucu oturumu (RLS'siz çağrı).
-- Geri almak: DROP FUNCTION deployment_runtime_lookup(text); ALTER TABLE deployments DROP COLUMN engine_workload_id, DROP COLUMN runtime;  (önce hiçbir satırın ENGINE olmadığını doğrula: SELECT count(*) FROM deployments WHERE runtime = 'ENGINE')
ALTER TABLE deployments
    ADD COLUMN IF NOT EXISTS runtime text NOT NULL DEFAULT 'COOLIFY',
    ADD COLUMN IF NOT EXISTS engine_workload_id text;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deployments_runtime_check') THEN
        ALTER TABLE deployments ADD CONSTRAINT deployments_runtime_check CHECK (runtime IN ('COOLIFY', 'ENGINE'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deployments_engine_workload_id_key') THEN
        ALTER TABLE deployments ADD CONSTRAINT deployments_engine_workload_id_key UNIQUE (engine_workload_id);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deployments_engine_runtime_workload') THEN
        -- ENGINE satırının bir iş yükü kimliği olmak zorunda; kimliksiz ENGINE satırı hiçbir çağrıyı yönlendiremez.
        ALTER TABLE deployments ADD CONSTRAINT deployments_engine_runtime_workload CHECK (runtime <> 'ENGINE' OR engine_workload_id IS NOT NULL);
    END IF;
END $$;

CREATE OR REPLACE FUNCTION deployment_runtime_lookup(p_coolify_app_uuid text)
RETURNS TABLE (deployment_id uuid, user_id uuid, runtime text, engine_workload_id text)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
  SELECT d.id, d.user_id, d.runtime, d.engine_workload_id
  FROM deployments d
  WHERE d.coolify_app_uuid = p_coolify_app_uuid AND app_current_user_id() IS NULL
$$;
REVOKE ALL ON FUNCTION deployment_runtime_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION deployment_runtime_lookup(text) TO hosting_app;
