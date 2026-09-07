-- 011 — Faturalar, kalemler ve ödemeler.
--
-- e-Arşiv entegrasyonu şimdilik yok; kendi iç numaramızla ilerliyoruz
-- (NMB-2026-0001). Entegrasyon geldiğinde bu numara "bizim referansımız"
-- olarak kalır, resmî seri/sıra numarası ayrı bir alana yazılır.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

/*
 * Fatura numarası BOŞLUKSUZ ve sıralı olmalı; mali açıdan atlanan numara
 * açıklanması gereken bir şeydir. Bu yüzden numara uygulamada değil, tek
 * bir satırı kilitleyen bu fonksiyonda üretiliyor: aynı anda gelen iki
 * sipariş sırayla bekler, ikisi de aynı numarayı alamaz.
 */
CREATE TABLE IF NOT EXISTS invoice_counters (
    year        INTEGER PRIMARY KEY,
    last_number INTEGER NOT NULL DEFAULT 0
);

CREATE OR REPLACE FUNCTION next_invoice_number()
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    current_year integer := EXTRACT(YEAR FROM NOW())::integer;
    seq integer;
BEGIN
    INSERT INTO invoice_counters (year, last_number)
    VALUES (current_year, 1)
    ON CONFLICT (year) DO UPDATE
        SET last_number = invoice_counters.last_number + 1
    RETURNING last_number INTO seq;

    RETURN 'NMB-' || current_year || '-' || lpad(seq::text, 4, '0');
END;
$$;

-- ---------------------------------------------------------------- fatura ----

CREATE TABLE IF NOT EXISTS invoices (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    service_id  UUID REFERENCES services(id) ON DELETE SET NULL,
    number      TEXT NOT NULL UNIQUE,
    status      TEXT NOT NULL DEFAULT 'UNPAID',
    currency    CHAR(3) NOT NULL DEFAULT 'TRY',
    -- Tutarlar kalemlerden hesaplanıp buraya yazılıyor; sonradan plan
    -- fiyatı değişse bile fatura değişmez.
    subtotal    NUMERIC(12, 2) NOT NULL DEFAULT 0,
    tax_rate    NUMERIC(5, 2) NOT NULL DEFAULT 20,
    tax_amount  NUMERIC(12, 2) NOT NULL DEFAULT 0,
    total       NUMERIC(12, 2) NOT NULL DEFAULT 0,
    -- Hangi dönemin bedeli.
    period_start TIMESTAMPTZ,
    period_end   TIMESTAMPTZ,
    issued_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    due_at      TIMESTAMPTZ NOT NULL,
    paid_at     TIMESTAMPTZ,
    cancelled_at TIMESTAMPTZ,
    -- e-Arşiv entegrasyonu geldiğinde resmî numara buraya.
    external_number TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT invoices_status_check CHECK (status IN (
        'UNPAID', 'PAID', 'CANCELLED', 'REFUNDED'
    ))
);

CREATE INDEX IF NOT EXISTS invoices_user_idx   ON invoices (user_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS invoices_status_idx ON invoices (status, due_at);

CREATE TABLE IF NOT EXISTS invoice_lines (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    invoice_id  UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    -- Fatura kalemi metni satın alma anında donuyor: plan adı sonradan
    -- değişse bile eski fatura aynı kalmalı.
    description TEXT NOT NULL,
    quantity    INTEGER NOT NULL DEFAULT 1,
    unit_price  NUMERIC(12, 2) NOT NULL,
    total       NUMERIC(12, 2) NOT NULL,
    sort_order  INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS invoice_lines_invoice_idx ON invoice_lines (invoice_id, sort_order);

-- --------------------------------------------------------------- ödemeler ----

CREATE TABLE IF NOT EXISTS payments (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    invoice_id   UUID NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    amount       NUMERIC(12, 2) NOT NULL,
    currency     CHAR(3) NOT NULL DEFAULT 'TRY',
    -- MANUAL: elle onaylandı (ödeme sağlayıcısı bağlanana kadar)
    method       TEXT NOT NULL DEFAULT 'MANUAL',
    provider     TEXT,
    provider_ref TEXT,
    status       TEXT NOT NULL DEFAULT 'SUCCEEDED',
    paid_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT payments_status_check CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'))
);

CREATE INDEX IF NOT EXISTS payments_invoice_idx ON payments (invoice_id);
CREATE INDEX IF NOT EXISTS payments_user_idx    ON payments (user_id, paid_at DESC);

-- ------------------------------------------------------------ yetki / RLS ----

GRANT SELECT ON invoices, invoice_lines, payments TO hosting_app;

ALTER TABLE invoices      ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments      ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS invoices_self ON invoices;
CREATE POLICY invoices_self ON invoices
    FOR SELECT TO hosting_app
    USING (user_id = app_current_user_id());

/* Kalem, bağlı olduğu faturanın sahibine görünür. */
DROP POLICY IF EXISTS invoice_lines_self ON invoice_lines;
CREATE POLICY invoice_lines_self ON invoice_lines
    FOR SELECT TO hosting_app
    USING (EXISTS (
        SELECT 1 FROM invoices i
        WHERE i.id = invoice_lines.invoice_id AND i.user_id = app_current_user_id()
    ));

DROP POLICY IF EXISTS payments_self ON payments;
CREATE POLICY payments_self ON payments
    FOR SELECT TO hosting_app
    USING (user_id = app_current_user_id());

-- Yazma işlemleri yalnızca aşağıdaki fonksiyonlardan: fatura tutarı ve
-- durumu uygulamanın serbestçe değiştirebileceği bir şey olmamalı.

/**
 * Hizmet için fatura keser.
 *
 * KDV oranı ve tutarlar burada hesaplanıp donuyor; plan fiyatı sonradan
 * değişse bile kesilmiş fatura aynı kalır.
 */
-- Tam fatura satırını döndürür.
--
-- Yalnızca (id, number, total) döndürdüğü bir dönem oldu; sipariş sonrası
-- fatura e-postası ara toplam ve KDV'yi de kullandığı için postada
-- "NaN ₺" ve "KDV (%undefined)" çıkıyordu. Eksik alanları e-posta
-- tarafında yeniden hesaplamak yerine kaynak düzeltildi.
--
-- Dönüş tipi değiştiği için CREATE OR REPLACE yetmiyor: bu dosya her
-- migration'da yeniden çalıştığından önce düşürülmesi gerekiyor.
DROP FUNCTION IF EXISTS invoice_create_for_service(uuid, text, numeric, numeric, integer, timestamptz, timestamptz);

CREATE FUNCTION invoice_create_for_service(
    p_service_id uuid,
    p_description text,
    p_unit_price numeric,
    p_tax_rate numeric DEFAULT 20,
    p_due_days integer DEFAULT 7,
    p_period_start timestamptz DEFAULT NULL,
    p_period_end timestamptz DEFAULT NULL
)
RETURNS SETOF invoices
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    svc RECORD;
    inv_id uuid;
    inv_number text;
    tax numeric(12,2);
BEGIN
    SELECT s.id, s.user_id, s.currency INTO svc FROM services s WHERE s.id = p_service_id;
    IF svc.id IS NULL THEN
        RAISE EXCEPTION 'hizmet bulunamadı: %', p_service_id;
    END IF;

    tax := round(p_unit_price * p_tax_rate / 100, 2);
    inv_number := next_invoice_number();

    INSERT INTO invoices (
        user_id, service_id, number, status, currency,
        subtotal, tax_rate, tax_amount, total,
        period_start, period_end, due_at
    )
    VALUES (
        svc.user_id, svc.id, inv_number, 'UNPAID', COALESCE(svc.currency, 'TRY'),
        p_unit_price, p_tax_rate, tax, p_unit_price + tax,
        p_period_start, p_period_end, NOW() + (p_due_days || ' days')::interval
    )
    RETURNING invoices.id INTO inv_id;

    INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price, total)
    VALUES (inv_id, p_description, 1, p_unit_price, p_unit_price);

    RETURN QUERY SELECT * FROM invoices WHERE invoices.id = inv_id;
END;
$$;

/**
 * Ödemeyi kaydedip faturayı kapatır ve hizmeti etkinleştirir.
 *
 * Üçü tek işlemde: ödeme alınıp fatura açık kalırsa müşteri iki kez öder;
 * fatura kapanıp hizmet açılmazsa parası alınmış ama hizmet verilmemiş olur.
 */
CREATE OR REPLACE FUNCTION invoice_mark_paid(
    p_invoice_id uuid,
    p_method text DEFAULT 'MANUAL',
    p_provider text DEFAULT NULL,
    p_provider_ref text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    inv RECORD;
BEGIN
    SELECT * INTO inv FROM invoices WHERE id = p_invoice_id FOR UPDATE;
    IF inv.id IS NULL THEN
        RAISE EXCEPTION 'fatura bulunamadı: %', p_invoice_id;
    END IF;

    -- Zaten ödenmişse tekrar ödeme kaydı açma; bu, çift tıklamada ya da
    -- sağlayıcının aynı bildirimi iki kez göndermesinde devreye giriyor.
    IF inv.status = 'PAID' THEN
        RETURN false;
    END IF;

    UPDATE invoices
    SET status = 'PAID', paid_at = NOW(), updated_at = NOW()
    WHERE id = p_invoice_id;

    INSERT INTO payments (invoice_id, user_id, amount, currency, method, provider, provider_ref)
    VALUES (p_invoice_id, inv.user_id, inv.total, inv.currency, p_method, p_provider, p_provider_ref);

    -- Ödenen fatura bir hizmete aitse hizmet başlasın.
    IF inv.service_id IS NOT NULL THEN
        UPDATE services
        SET status = 'ACTIVE',
            started_at = COALESCE(started_at, NOW()),
            period_ends_at = COALESCE(inv.period_end, period_ends_at),
            updated_at = NOW()
        WHERE id = inv.service_id AND status IN ('PENDING', 'PROVISIONING');
    END IF;

    RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION invoice_list(p_user_id uuid)
RETURNS SETOF invoices
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT * FROM invoices WHERE user_id = p_user_id ORDER BY issued_at DESC;
$$;

REVOKE ALL ON FUNCTION next_invoice_number() FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_create_for_service(uuid, text, numeric, numeric, integer, timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_mark_paid(uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_list(uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION invoice_create_for_service(uuid, text, numeric, numeric, integer, timestamptz, timestamptz) TO hosting_app;
GRANT EXECUTE ON FUNCTION invoice_mark_paid(uuid, text, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION invoice_list(uuid) TO hosting_app;
