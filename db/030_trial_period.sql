-- 030 — 14 günlük ücretsiz deneme.
--
-- Ödeme alınmasa da T.C. kimlik/ad/soyad/telefon/adres index.js'te
-- `assertPurchaseProfileComplete` ile zorunlu (hukuki iz sürülebilirlik
-- için). Bu, e-posta bazlı kötüye kullanımın YERİNE değil YANINA geçen üç
-- bağımsız katman içindir:
--   1) bilinen geçici ("temp mail") e-posta alan adları reddedilir
--      (bkz. src/config/disposable-domains.js),
--   2) e-posta; Gmail nokta/"+etiket" varyasyonları ve genel "+etiket"
--      ekleri aynı kimlik sayılacak şekilde uygulamada kanonikleştirilir,
--   3) kanonik e-posta VE kullanıcı kimliği `trial_claims` tablosunda KALICI
--      olarak işaretlenir — hesap silinse/e-posta değişse bile bir daha
--      ikinci deneme hakkı doğmaz.
--
-- Askıya alma zamanlaması normal ödeme gecikmesinden (SUSPEND_GRACE_DAYS,
-- varsayılan 7 gün) bilinçli olarak farklı ve çok daha kısa tutuluyor:
-- deneme, önceden başarılı bir ödeme geçmişi/güveni olmayan bir hesapta
-- açıldığı için borç biriktirme riski normal müşteriden farklı — 15. günde
-- (14 gün deneme + 1 gün vade) kesin askı var.

ALTER TABLE plans ADD COLUMN IF NOT EXISTS trial_days INTEGER;

-- İlk sürümde yalnızca konteyner paketlerinde deneme var; ürün ekibi
-- ileride başka kategorilere de trial_days atayarak genişletebilir.
UPDATE plans SET trial_days = 14 WHERE kind = 'CONTAINER';

ALTER TABLE services ADD COLUMN IF NOT EXISTS is_trial BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS services_is_trial_idx ON services (is_trial) WHERE is_trial;

-- ------------------------------------------------------------- deneme kaydı ----
--
-- Kullanıcı satırından BAĞIMSIZ kalıcılık şart: hesap silinse bile bu
-- kanonik e-postanın deneme hakkı bir daha açılmamalı. Bu yüzden FK'ler
-- ON DELETE CASCADE değil SET NULL — satır kalıcı, yalnızca işaretçiler düşer.
CREATE TABLE IF NOT EXISTS trial_claims (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email_canonical  TEXT NOT NULL,
    user_id          UUID REFERENCES users(id) ON DELETE SET NULL,
    service_id       UUID REFERENCES services(id) ON DELETE SET NULL,
    claimed_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS trial_claims_email_canonical_key
    ON trial_claims (email_canonical);
-- Bir kullanıcı hesabı da ömür boyu yalnızca bir kez deneme alabilir
-- (kanonik e-postasını sonradan değiştirse bile). NULL'a izin veren kısmi
-- indeks: hesabı silinen bir satırın user_id'si NULL'a düşünce yeni bir
-- deneme claim'iyle çakışmasın.
CREATE UNIQUE INDEX IF NOT EXISTS trial_claims_user_id_key
    ON trial_claims (user_id) WHERE user_id IS NOT NULL;

-- Yalnızca sunucu koduna (hosting_app) açık; doğrudan tabloya erişim yok,
-- her şey aşağıdaki SECURITY DEFINER fonksiyonundan geçiyor.
REVOKE ALL ON trial_claims FROM PUBLIC;

/**
 * Deneme hakkını atomik biçimde rezerve eder.
 *
 * Aynı kanonik e-posta ya da aynı kullanıcı kimliği daha önce rezerve
 * ettiyse (iki UNIQUE indeksten biri çakışırsa) sessizce false döner —
 * çağıran taraf bunu "hak zaten kullanılmış" olarak yorumlar. Eşzamanlı iki
 * istek aynı anda gelse bile veritabanı satır kilidiyle yalnızca biri kazanır.
 */
CREATE OR REPLACE FUNCTION trial_claim_reserve(p_user_id UUID, p_email_canonical TEXT)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    INSERT INTO trial_claims (user_id, email_canonical)
    VALUES (p_user_id, p_email_canonical)
    ON CONFLICT DO NOTHING;

    RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION trial_claim_reserve(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION trial_claim_reserve(UUID, TEXT) TO hosting_app;

/** Panelde "ücretsiz deneme başlat" düğmesini göstermeden önceki kontrol. */
CREATE OR REPLACE FUNCTION trial_claim_exists_for_user(p_user_id UUID)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT EXISTS (SELECT 1 FROM trial_claims WHERE user_id = p_user_id);
$$;

REVOKE ALL ON FUNCTION trial_claim_exists_for_user(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION trial_claim_exists_for_user(UUID) TO hosting_app;

-- ------------------------------------------------------- ödeme geri açılışı ----
--
-- Bir deneme hizmetinin faturası ödendiği an artık deneme değil, normal
-- ücretli bir abonelik olur — bir daha "deneme bitti" uyarısı görünmemeli.
DROP FUNCTION IF EXISTS invoice_mark_paid(uuid, text, text, text);

CREATE FUNCTION invoice_mark_paid(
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

    IF inv.status = 'PAID' THEN
        RETURN false;
    END IF;

    UPDATE invoices
    SET status = 'PAID', paid_at = NOW(), updated_at = NOW()
    WHERE id = p_invoice_id;

    INSERT INTO payments (invoice_id, user_id, amount, currency, method, provider, provider_ref)
    VALUES (p_invoice_id, inv.user_id, inv.total, inv.currency, p_method, p_provider, p_provider_ref);

    IF inv.service_id IS NOT NULL THEN
        UPDATE services
        SET status = 'ACTIVE',
            is_trial = false,
            started_at = COALESCE(started_at, NOW()),
            period_ends_at = COALESCE(inv.period_end, period_ends_at),
            updated_at = NOW()
        WHERE id = inv.service_id AND status IN ('PENDING', 'PROVISIONING', 'ACTIVE', 'SUSPENDED');
    END IF;

    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION invoice_mark_paid(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION invoice_mark_paid(uuid, text, text, text) TO hosting_app;

-- ------------------------------------------------------------ cron sorguları ----

-- `is_trial` eklendi: cron bu sütuna bakarak yenileme faturasının vadesini
-- deneme (kısa) ile normal yenileme (INVOICE_DUE_DAYS) arasında ayırt eder.
DROP FUNCTION IF EXISTS billing_services_due(integer);

CREATE FUNCTION billing_services_due(p_lead_days integer DEFAULT 3)
RETURNS TABLE (
    id uuid, user_id uuid, user_email text, plan_id text, label text,
    billing_cycle text, unit_price numeric, currency text, period_ends_at timestamptz,
    is_trial boolean
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT s.id, s.user_id, u.email::text, s.plan_id::text, s.label::text,
           s.billing_cycle::text, s.unit_price, s.currency::text, s.period_ends_at,
           s.is_trial
    FROM services s
    JOIN users u ON u.id = s.user_id
    WHERE s.status = 'ACTIVE'
      AND s.period_ends_at IS NOT NULL
      AND s.period_ends_at <= NOW() + (GREATEST(p_lead_days, 0) || ' days')::interval
      AND NOT EXISTS (
          SELECT 1 FROM invoices i
          WHERE i.service_id = s.id AND i.period_start = s.period_ends_at
      );
$$;

-- Normal (deneme dışı) yenilemede eskisiyle birebir aynı davranış: deneme
-- hizmetleri artık kendi fonksiyonundan (trial_services_to_suspend) geçiyor,
-- burada bilerek hariç tutuluyor — aksi hâlde iki farklı vade/askı süresi
-- aynı satıra iki kez uygulanmaya çalışılırdı.
CREATE OR REPLACE FUNCTION billing_services_to_suspend(p_grace_days integer DEFAULT 7)
RETURNS TABLE (id uuid, user_id uuid, user_email text, invoice_id uuid, invoice_number text)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT DISTINCT ON (s.id) s.id, s.user_id, u.email::text, i.id, i.number::text
    FROM services s
    JOIN invoices i ON i.service_id = s.id AND i.status = 'UNPAID'
    JOIN users u ON u.id = s.user_id
    WHERE s.status = 'ACTIVE'
      AND s.is_trial IS NOT TRUE
      AND i.due_at <= NOW() - (GREATEST(p_grace_days, 0) || ' days')::interval
    ORDER BY s.id, i.due_at ASC;
$$;

-- Deneme süresi dolan hizmetler için AYRI, çok daha kısa vade toleransı.
-- Aynı sorgu şeklini `billing_services_to_suspend` ile bilerek koruyoruz;
-- tek fark `s.is_trial = true` filtresi ve varsayılan gün sayısı.
CREATE OR REPLACE FUNCTION trial_services_to_suspend(p_grace_days integer DEFAULT 1)
RETURNS TABLE (id uuid, user_id uuid, user_email text, invoice_id uuid, invoice_number text)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT DISTINCT ON (s.id) s.id, s.user_id, u.email::text, i.id, i.number::text
    FROM services s
    JOIN invoices i ON i.service_id = s.id AND i.status = 'UNPAID'
    JOIN users u ON u.id = s.user_id
    WHERE s.status = 'ACTIVE'
      AND s.is_trial IS TRUE
      AND i.due_at <= NOW() - (GREATEST(p_grace_days, 0) || ' days')::interval
    ORDER BY s.id, i.due_at ASC;
$$;

REVOKE ALL ON FUNCTION billing_services_due(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing_services_to_suspend(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION trial_services_to_suspend(integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION billing_services_due(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION billing_services_to_suspend(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION trial_services_to_suspend(integer) TO hosting_app;
