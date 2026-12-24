-- 005 — Ürün kataloğu, abonelikler ve dağıtımlar.
--
-- Neden katalog veritabanında:
--   Sipariş fiyatı istemciden ASLA alınamaz. Panel "profesyonel paketi
--   istiyorum" der, tutarı sunucu buradan okur. Pazarlama metinleri
--   (paket tanıtımı, özellik listeleri) panelde kalmaya devam ediyor —
--   burada yalnızca ticari gerçekler var: fiyat, limit, kota.
--
-- Neden limitlerin kopyası abonelikte:
--   Plan sonradan değişirse (fiyat zammı, limit düşürme) mevcut müşterinin
--   aldığı şey değişmemeli. Abonelik satın alma anındaki değerleri kendi
--   satırında taşıyor.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ------------------------------------------------------------- katalog ----

CREATE TABLE IF NOT EXISTS plans (
    id            TEXT PRIMARY KEY,
    -- Katalogdaki görünen kategori: shared | container | vps | vds | domain
    category      TEXT NOT NULL,
    -- Sağlama yolu. CONTAINER olanlar Coolify üzerinden otomatik kurulur;
    -- MANUAL olanlar sipariş kaydı açar ve elle işlenir (MVP'de VPS/VDS/alan adı).
    kind          TEXT NOT NULL DEFAULT 'MANUAL',
    -- Fatura ve yönetim ekranı için ad; arayüz metni panelin çeviri
    -- dosyalarından gelir, burası kayıt amaçlı.
    name          JSONB NOT NULL,
    monthly_price NUMERIC(10, 2) NOT NULL,
    -- Yıllık ödemede ₺/ay karşılığı; yıllık toplam = yearly_price * 12.
    yearly_price  NUMERIC(10, 2) NOT NULL,
    currency      CHAR(3) NOT NULL DEFAULT 'TRY',
    -- Kaynak tavanları. Konteyner gerçekten bunları almalı (Docker sınırları).
    cpu_limit     NUMERIC(4, 2),
    memory_mb     INTEGER,
    disk_gb       INTEGER,
    -- Bu abonelik altında kaç uygulama dağıtılabilir.
    app_quota     INTEGER NOT NULL DEFAULT 1,
    sort_order    INTEGER NOT NULL DEFAULT 0,
    active        BOOLEAN NOT NULL DEFAULT true,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT plans_kind_check CHECK (kind IN ('CONTAINER', 'MANUAL'))
);

-- ---------------------------------------------------------- abonelikler ----

CREATE TABLE IF NOT EXISTS services (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan_id        TEXT NOT NULL REFERENCES plans(id),
    -- Müşterinin verdiği ad ("Blog sunucum"). Boşsa panel plan adını gösterir.
    label          TEXT,
    status         TEXT NOT NULL DEFAULT 'PENDING',
    billing_cycle  TEXT NOT NULL DEFAULT 'MONTHLY',
    -- Satın alma anındaki ₺/ay. Plan zamlanırsa bu satır etkilenmez.
    unit_price     NUMERIC(10, 2) NOT NULL,
    currency       CHAR(3) NOT NULL DEFAULT 'TRY',
    -- Plan limitlerinin o andaki kopyası.
    cpu_limit      NUMERIC(4, 2),
    memory_mb      INTEGER,
    disk_gb        INTEGER,
    app_quota      INTEGER NOT NULL DEFAULT 1,
    started_at     TIMESTAMPTZ,
    -- Bir sonraki fatura tarihi; iptal edilince dondurulur.
    period_ends_at TIMESTAMPTZ,
    cancelled_at   TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT services_status_check CHECK (status IN (
        'PENDING',       -- sipariş alındı, ödeme/onay bekliyor
        'PROVISIONING',  -- kurulum sürüyor
        'ACTIVE',
        'SUSPENDED',     -- ödeme gecikmesi ya da kötüye kullanım
        'CANCELLED',     -- dönem sonunda kapanacak
        'TERMINATED'     -- kapandı, kaynaklar silindi
    )),
    CONSTRAINT services_cycle_check CHECK (billing_cycle IN ('MONTHLY', 'YEARLY'))
);

CREATE INDEX IF NOT EXISTS services_user_id_idx ON services (user_id);
CREATE INDEX IF NOT EXISTS services_status_idx  ON services (status);

-- ----------------------------------------------------------- dağıtımlar ----

CREATE TABLE IF NOT EXISTS deployments (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    service_id           UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    -- RLS politikası join'siz çalışsın diye kopyalandı. Tutarlılığı aşağıdaki
    -- tetikleyici koruyor: yanlış kullanıcıya bağlanamaz.
    user_id              UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name                 TEXT NOT NULL,
    repo_url             TEXT,
    branch               TEXT NOT NULL DEFAULT 'main',
    -- dockerfile | compose | nixpacks — depoda ne bulunduğuna göre.
    build_pack           TEXT,
    -- Otomatik verilen adres: <ad>-<rastgele>.nimbusapp.com
    domain               TEXT UNIQUE,
    -- Müşterinin kendi alan adı; sertifika bu ada göre üretilir.
    custom_domain        TEXT UNIQUE,
    status               TEXT NOT NULL DEFAULT 'QUEUED',
    auto_deploy          BOOLEAN NOT NULL DEFAULT true,
    -- Coolify eşlemesi. Bizim kayıtla oradaki uygulama arasındaki tek bağ.
    coolify_app_uuid     TEXT UNIQUE,
    coolify_project_uuid TEXT,
    last_deployed_at     TIMESTAMPTZ,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT deployments_status_check CHECK (status IN (
        'QUEUED', 'BUILDING', 'LIVE', 'FAILED', 'STOPPED'
    ))
);

CREATE INDEX IF NOT EXISTS deployments_service_id_idx ON deployments (service_id);
CREATE INDEX IF NOT EXISTS deployments_user_id_idx    ON deployments (user_id);

/**
 * `deployments.user_id` hizmetin sahibiyle aynı olmak zorunda.
 * Kopyalanmış bir alan olduğu için uygulamanın doğru doldurmasına
 * güvenmek yerine veritabanı zorluyor — yanlış değer RLS'i delerdi.
 */
CREATE OR REPLACE FUNCTION deployments_owner_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    owner uuid;
BEGIN
    SELECT s.user_id INTO owner FROM services s WHERE s.id = NEW.service_id;
    IF owner IS NULL THEN
        RAISE EXCEPTION 'services satırı yok: %', NEW.service_id;
    END IF;
    IF NEW.user_id IS DISTINCT FROM owner THEN
        RAISE EXCEPTION 'deployments.user_id hizmet sahibiyle uyuşmuyor';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS deployments_owner_guard_trg ON deployments;
CREATE TRIGGER deployments_owner_guard_trg
    BEFORE INSERT OR UPDATE ON deployments
    FOR EACH ROW EXECUTE FUNCTION deployments_owner_guard();

-- ------------------------------------------------------- yetki ve RLS ----

-- Katalog herkese açık okunur; yazma yalnızca sahipte (ileride admin uçları).
GRANT SELECT ON plans TO hosting_app;

GRANT SELECT, INSERT, UPDATE ON services TO hosting_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON deployments TO hosting_app;

ALTER TABLE services    ENABLE ROW LEVEL SECURITY;
ALTER TABLE deployments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS services_self ON services;
CREATE POLICY services_self ON services
    FOR ALL TO hosting_app
    USING (user_id = app_current_user_id())
    WITH CHECK (user_id = app_current_user_id());

DROP POLICY IF EXISTS deployments_self ON deployments;
CREATE POLICY deployments_self ON deployments
    FOR ALL TO hosting_app
    USING (user_id = app_current_user_id())
    WITH CHECK (user_id = app_current_user_id());

-- --------------------------------------------------------- katalog verisi ----

-- Fiyatlar panelin katalog modülüyle aynı. Sipariş tutarı BURADAN okunur;
-- panel yalnızca hangi paketin istendiğini söyler.
INSERT INTO plans (id, category, kind, name, monthly_price, yearly_price,
                   cpu_limit, memory_mb, disk_gb, app_quota, sort_order)
VALUES
    -- Paylaşımlı hosting (elle sağlanır)
    ('baslangic',          'shared',    'MANUAL',
     '{"tr":"Başlangıç","en":"Starter","zh":"入门版"}',            49,   39,  NULL, NULL,  10, 1, 10),
    ('profesyonel',        'shared',    'MANUAL',
     '{"tr":"Profesyonel","en":"Professional","zh":"专业版"}',    129,   99,  NULL, NULL,  50, 10, 20),
    ('isletme',            'shared',    'MANUAL',
     '{"tr":"İşletme","en":"Business","zh":"企业版"}',            279,  219,  NULL, NULL, 150, 25, 30),
    ('kurumsal',           'shared',    'MANUAL',
     '{"tr":"Kurumsal","en":"Enterprise","zh":"旗舰版"}',         649,  499,  NULL, NULL, 400, 100, 40),

    -- Konteyner (Coolify ile otomatik sağlanır)
    ('container-basic',    'container', 'CONTAINER',
     '{"tr":"Konteyner Başlangıç","en":"Container Starter","zh":"容器入门版"}',
                                                                  129,   99,  1.0, 2048,  20, 1, 110),
    ('container-standard', 'container', 'CONTAINER',
     '{"tr":"Konteyner Standart","en":"Container Standard","zh":"容器标准版"}',
                                                                  249,  189,  2.0, 4096,  50, 3, 120),
    ('container-pro',      'container', 'CONTAINER',
     '{"tr":"Konteyner Pro","en":"Container Pro","zh":"容器专业版"}',
                                                                  549,  429,  4.0, 8192, 120, 10, 130),

    -- Sanal sunucular (elle sağlanır)
    ('vps-2',   'vps', 'MANUAL', '{"tr":"VPS 2","en":"VPS 2","zh":"VPS 2"}',       289,  229, 2.0,  4096,  80, 1, 210),
    ('vps-4',   'vps', 'MANUAL', '{"tr":"VPS 4","en":"VPS 4","zh":"VPS 4"}',       579,  459, 4.0,  8192, 160, 1, 220),
    ('vps-8',   'vps', 'MANUAL', '{"tr":"VPS 8","en":"VPS 8","zh":"VPS 8"}',      1090,  869, 8.0, 16384, 320, 1, 230),

    ('vds-start', 'vds', 'MANUAL', '{"tr":"VDS Start","en":"VDS Start","zh":"VDS Start"}', 2490, 1990,  4.0, 16384,  400, 1, 310),
    ('vds-pro',   'vds', 'MANUAL', '{"tr":"VDS Pro","en":"VDS Pro","zh":"VDS Pro"}',       4290, 3490,  8.0, 32768,  800, 1, 320),
    ('vds-max',   'vds', 'MANUAL', '{"tr":"VDS Max","en":"VDS Max","zh":"VDS Max"}',       7900, 6490, 16.0, 65536, 1600, 1, 330),

    -- Alan adları: yıllık ürün. monthly_price ilk yıl, yearly_price yenileme.
    ('domain-com',   'domain', 'MANUAL', '{"tr":".com","en":".com","zh":".com"}',     35, 419, NULL, NULL, NULL, 1, 410),
    ('domain-comtr', 'domain', 'MANUAL', '{"tr":".com.tr","en":".com.tr","zh":".com.tr"}', 24, 289, NULL, NULL, NULL, 1, 420),
    ('domain-dev',   'domain', 'MANUAL', '{"tr":".dev","en":".dev","zh":".dev"}',     44, 529, NULL, NULL, NULL, 1, 430)
ON CONFLICT (id) DO UPDATE SET
    category      = EXCLUDED.category,
    kind          = EXCLUDED.kind,
    name          = EXCLUDED.name,
    monthly_price = EXCLUDED.monthly_price,
    yearly_price  = EXCLUDED.yearly_price,
    cpu_limit     = EXCLUDED.cpu_limit,
    memory_mb     = EXCLUDED.memory_mb,
    disk_gb       = EXCLUDED.disk_gb,
    app_quota     = EXCLUDED.app_quota,
    sort_order    = EXCLUDED.sort_order,
    updated_at    = NOW();
