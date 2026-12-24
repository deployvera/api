-- 238 — Faturalama iletişimi: (1) sahibe para hareketi bildirimleri, (2) faturada indirim dökümü,
-- (3) ödemesi tamamlanmayan müşteriye kurtarma e-postaları.
--
-- billing_notices: tek bir "gönderildi mi?" defteri. dedupe_key birincil anahtardır; aynı olay (fatura x bildirim türü) iki kez
-- talep edilemez, webhook tekrarları ve eşzamanlı döngüler çifte e-posta üretmez. Tablo yalnız SECURITY DEFINER fonksiyonlarla
-- okunur/yazılır (RLS açık, politika yok); uygulama rolüne doğrudan yetki verilmez.
-- Geri almak: DROP FUNCTION billing_notice_claim(text,uuid,text,text,integer,integer), billing_notice_finish(text,text),
--   billing_owner_events_due(integer,integer,uuid), billing_notice_context(uuid), billing_notice_user_context(uuid,text), billing_recovery_claim(integer,integer[],integer,boolean),
--   invoice_set_discount_meta(uuid,text,text,numeric,numeric); DROP TABLE billing_notices;
--   ALTER TABLE invoices DROP COLUMN discount_kind, DROP COLUMN discount_code, DROP COLUMN discount_percent;

-- Kilit beklemesi sınırlı: yoğun bir tabloda uzun kuyruk oluşturmak yerine hızlı hata ver (migration yeniden denenebilir).
SET lock_timeout = '5s';

-- 1) Faturada indirim bilgisi. discount_id bir Paddle kimliğidir (dsc_…); kod/yüzde/tür Paddle webhook'unda (ya da IBAN siparişinde
--    hizmetin kurucu indiriminden) yazılır. Tutarlar DEĞİŞMEZ: subtotal indirim SONRASI, total = subtotal + KDV.
ALTER TABLE invoices
    ADD COLUMN IF NOT EXISTS discount_kind text,
    ADD COLUMN IF NOT EXISTS discount_code text,
    ADD COLUMN IF NOT EXISTS discount_percent numeric(5, 2);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoices_discount_kind_check') THEN
        ALTER TABLE invoices ADD CONSTRAINT invoices_discount_kind_check
            CHECK (discount_kind IS NULL OR discount_kind IN ('FOUNDER', 'CODE', 'FREE')) NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoices_discount_percent_range') THEN
        ALTER TABLE invoices ADD CONSTRAINT invoices_discount_percent_range
            CHECK (discount_percent IS NULL OR (discount_percent >= 0 AND discount_percent <= 100)) NOT VALID;
    END IF;
END $$;
-- Doğrulama ayrı ifade: tabloyu uzun süre kilitlemeden mevcut satırları denetler (yeni sütunlar NULL olduğundan hızlıdır).
ALTER TABLE invoices VALIDATE CONSTRAINT invoices_discount_kind_check;
ALTER TABLE invoices VALIDATE CONSTRAINT invoices_discount_percent_range;

-- Geçmiş satırlar: kimliği bilinen Paddle indirimleri ve tam indirimler türlenir (kod/yüzde geçmişte saklanmadı; yüzde
-- gösterimde discount_amount / (subtotal + discount_amount) oranından türetilir).
UPDATE invoices i
SET discount_kind = CASE
        WHEN i.is_free_discount THEN 'FREE'
        WHEN i.discount_id = (SELECT c.discount_id FROM paddle_discount_config c WHERE c.key = 'founder') THEN 'FOUNDER'
        WHEN i.discount_id = (SELECT c.discount_id FROM paddle_discount_config c WHERE c.key = 'admin_test_free') THEN 'FREE'
        ELSE NULL END
WHERE i.discount_kind IS NULL AND (i.is_free_discount OR i.discount_id IS NOT NULL);

CREATE OR REPLACE FUNCTION invoice_set_discount_meta(
    p_invoice_id uuid, p_kind text, p_code text DEFAULT NULL, p_percent numeric DEFAULT NULL, p_amount numeric DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;
    UPDATE invoices
    SET discount_kind = COALESCE(NULLIF(upper(trim(p_kind)), ''), discount_kind),
        discount_code = COALESCE(NULLIF(left(trim(COALESCE(p_code, '')), 64), ''), discount_code),
        discount_percent = COALESCE(LEAST(100, GREATEST(0, p_percent)), discount_percent),
        discount_amount = CASE WHEN p_amount IS NOT NULL AND p_amount > discount_amount THEN p_amount ELSE discount_amount END,
        updated_at = NOW()
    WHERE id = p_invoice_id;
END;
$$;
REVOKE ALL ON FUNCTION invoice_set_discount_meta(uuid, text, text, numeric, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION invoice_set_discount_meta(uuid, text, text, numeric, numeric) TO hosting_app;

-- 2) Bildirim defteri
CREATE TABLE IF NOT EXISTS billing_notices (
    dedupe_key text PRIMARY KEY,
    invoice_id uuid REFERENCES invoices(id) ON DELETE CASCADE,
    audience text NOT NULL CHECK (audience IN ('OWNER', 'CUSTOMER', 'SYSTEM')),
    notice text NOT NULL CHECK (notice ~ '^[A-Z0-9_]{3,40}$'),
    outcome text NOT NULL DEFAULT 'CLAIMED',
    attempts integer NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT NOW(),
    last_attempt_at timestamptz NOT NULL DEFAULT NOW(),
    sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS billing_notices_invoice_idx ON billing_notices (invoice_id, notice);
ALTER TABLE billing_notices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE billing_notices FROM PUBLIC;

-- Talep: yalnız kaydı ilk açan (ya da yeniden denenebilir bir BAŞARISIZ/ASKIDA kaydı devralan) çağrı true alır.
-- CLAIMED kaydı 30 dakikadan eskiyse süreç çökmüş sayılır ve devralınabilir (en çok p_max_attempts kez).
CREATE OR REPLACE FUNCTION billing_notice_claim(
    p_key text, p_invoice_id uuid, p_audience text, p_notice text,
    p_max_attempts integer DEFAULT 3, p_retry_minutes integer DEFAULT 10
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE won boolean;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;
    INSERT INTO billing_notices AS n (dedupe_key, invoice_id, audience, notice, outcome)
    VALUES (p_key, p_invoice_id, p_audience, p_notice, 'CLAIMED')
    ON CONFLICT (dedupe_key) DO UPDATE
        SET outcome = 'CLAIMED', attempts = n.attempts + 1, last_attempt_at = NOW()
        WHERE n.attempts < p_max_attempts
          AND ((n.outcome = 'FAILED' AND n.last_attempt_at <= NOW() - make_interval(mins => p_retry_minutes))
            OR (n.outcome = 'CLAIMED' AND n.last_attempt_at <= NOW() - INTERVAL '30 minutes'))
    RETURNING true INTO won;
    RETURN COALESCE(won, false);
END;
$$;

CREATE OR REPLACE FUNCTION billing_notice_finish(p_key text, p_outcome text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;
    UPDATE billing_notices
    SET outcome = left(upper(COALESCE(p_outcome, 'FAILED')), 40),
        sent_at = CASE WHEN upper(p_outcome) = 'SENT' THEN NOW() ELSE sent_at END,
        last_attempt_at = NOW()
    WHERE dedupe_key = p_key;
END;
$$;

-- Fatura bağlamı: sahibe giden e-postada ve müşteri kurtarma e-postasında gösterilecek alanlar (e-posta adresi dahil).
CREATE OR REPLACE FUNCTION billing_notice_context(p_invoice_id uuid)
RETURNS TABLE (
    invoice_id uuid, user_id uuid, email text, name text, language text, user_role text, user_status text,
    number text, status text, currency text, subtotal numeric, tax_rate numeric, tax_amount numeric, total numeric,
    billing_kind text, is_sandbox boolean, issued_at timestamptz, due_at timestamptz, paid_at timestamptz,
    period_start timestamptz, period_end timestamptz,
    discount_id text, discount_amount numeric, discount_kind text, discount_code text, discount_percent numeric, is_free_discount boolean,
    service_id uuid, service_status text, service_is_trial boolean, plan_id text, plan_name text, billing_cycle text,
    cpu_limit numeric, memory_mb integer, disk_gb integer, app_quota integer,
    service_provider text, pay_provider text, pay_method text, payment_failure boolean
)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;
    RETURN QUERY
    SELECT i.id, i.user_id, u.email::text, u.name::text,
           COALESCE(NULLIF(lower(trim(u.preferred_language)), ''),
                    CASE WHEN geo_normalize_country_code(COALESCE(u.signup_country_code, u.country)) = 'TR' THEN 'tr' ELSE 'en' END),
           u.role::text, u.status::text,
           i.number::text, i.status::text, i.currency::text, i.subtotal, i.tax_rate, i.tax_amount, i.total,
           i.billing_kind::text, (i.is_sandbox OR COALESCE(s.is_sandbox, false)), i.issued_at, i.due_at, i.paid_at,
           i.period_start, i.period_end,
           i.discount_id::text, i.discount_amount, i.discount_kind::text, i.discount_code::text, i.discount_percent, i.is_free_discount,
           s.id, s.status::text, COALESCE(s.is_trial, false), s.plan_id::text, (p.name ->> 'tr')::text, s.billing_cycle::text,
           s.cpu_limit, s.memory_mb, s.disk_gb, s.app_quota,
           s.payment_provider::text,
           (SELECT pay.provider::text FROM payments pay WHERE pay.invoice_id = i.id AND pay.status = 'SUCCEEDED' ORDER BY pay.paid_at DESC LIMIT 1),
           (SELECT pay.method::text FROM payments pay WHERE pay.invoice_id = i.id AND pay.status = 'SUCCEEDED' ORDER BY pay.paid_at DESC LIMIT 1),
           -- Kayıtlı başarısız ödeme girişimi (kart reddi vb.) ya da Paddle past_due: yalnız bu durumda e-posta "kartla ilgili sorun" diyebilir.
           (EXISTS (SELECT 1 FROM payment_attempts pa WHERE pa.invoice_id = i.id AND pa.status = 'FAILED')
            OR EXISTS (SELECT 1 FROM paddle_subscriptions ps WHERE ps.service_id = i.service_id AND ps.status = 'past_due'))
    FROM invoices i
    JOIN users u ON u.id = i.user_id
    LEFT JOIN services s ON s.id = i.service_id
    LEFT JOIN plans p ON p.id = s.plan_id
    WHERE i.id = p_invoice_id;
END;
$$;

-- Faturası olmayan bildirimler (ör. Paddle "ödeme başarısız" webhook'u) için müşteri: kullanıcı kimliğinden ya da Paddle müşteri kimliğinden.
CREATE OR REPLACE FUNCTION billing_notice_user_context(p_user_id uuid, p_paddle_customer_id text DEFAULT NULL)
RETURNS TABLE (user_id uuid, email text, name text)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;
    RETURN QUERY
    SELECT u.id, u.email::text, u.name::text
    FROM users u
    WHERE u.id = COALESCE(p_user_id, (SELECT pc.user_id FROM paddle_customers pc WHERE pc.customer_id = p_paddle_customer_id LIMIT 1))
    LIMIT 1;
END;
$$;
REVOKE ALL ON FUNCTION billing_notice_user_context(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_notice_user_context(uuid, text) TO hosting_app;

-- Sahibe bildirilecek olaylar. Her satır (fatura, olay) için talep ayrıca billing_notice_claim ile yapılır; burası yalnız aday listesidir.
--   OWNER_CREATED : ilk sipariş (INITIAL) faturası kesildi
--   OWNER_PAID    : fatura ödendi (hangi yoldan olursa olsun: Paddle, yönetici onayı, ücretsiz/%100 indirim, iyzico...)
--   OWNER_FAILED  : ilk sipariş p_abandon_minutes dakikadır ödenmedi ya da yenileme faturasının vadesi geçti
CREATE OR REPLACE FUNCTION billing_owner_events_due(p_limit integer DEFAULT 20, p_abandon_minutes integer DEFAULT 30, p_invoice_id uuid DEFAULT NULL)
RETURNS TABLE (out_invoice_id uuid, out_notice text, out_dedupe_key text)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;
    RETURN QUERY
    WITH cand AS (
        SELECT i.id AS invoice_id, 'OWNER_CREATED'::text AS notice, i.issued_at AS at
        FROM invoices i
        WHERE i.billing_kind = 'INITIAL' AND i.service_id IS NOT NULL AND i.issued_at > NOW() - INTERVAL '7 days'
        UNION ALL
        SELECT i.id, 'OWNER_PAID', i.paid_at
        FROM invoices i
        WHERE i.status = 'PAID' AND i.paid_at > NOW() - INTERVAL '7 days'
        UNION ALL
        SELECT i.id, 'OWNER_FAILED', COALESCE(i.due_at, i.issued_at)
        FROM invoices i
        WHERE i.status = 'UNPAID' AND i.total > 0 AND i.issued_at > NOW() - INTERVAL '30 days'
          AND ((i.billing_kind = 'INITIAL' AND i.issued_at <= NOW() - make_interval(mins => GREATEST(1, p_abandon_minutes)))
            OR (i.billing_kind = 'RENEWAL' AND i.due_at <= NOW()))
    )
    SELECT c.invoice_id, c.notice, 'inv:' || c.invoice_id::text || ':' || c.notice
    FROM cand c
    WHERE (p_invoice_id IS NULL OR c.invoice_id = p_invoice_id)
      AND NOT EXISTS (
        SELECT 1 FROM billing_notices n
        WHERE n.dedupe_key = 'inv:' || c.invoice_id::text || ':' || c.notice
          AND NOT (n.attempts < 3 AND ((n.outcome = 'FAILED' AND n.last_attempt_at <= NOW() - INTERVAL '10 minutes')
                                    OR (n.outcome = 'CLAIMED' AND n.last_attempt_at <= NOW() - INTERVAL '30 minutes')))
    )
    ORDER BY c.at, c.invoice_id
    LIMIT greatest(1, least(COALESCE(p_limit, 20), 100));
END;
$$;

-- Müşteri kurtarma e-postaları. Aday kuralları (hepsi birlikte):
--   * fatura UNPAID, tutar > 0, sandbox değil; hizmetli (alan adı vb. hizmetsiz faturalar kapsam dışı); hizmet askıda/iptal/silinmiş değil
--   * hesap ACTIVE + doğrulanmış + rol 'user'; adres bastırma (bounce/şikâyet) listesinde değil
--   * devam eden bir ödeme denemesi (son 20 dk) varsa 1. aşama atlanır
--   * aşama >= 2 (satış tonlu) için bülten çıkış listesi de dikkate alınır; aşama 1 ve yenileme yardımı işlemseldir
--   * INITIAL: yaş >= p_initial_minutes[k] olan en yüksek k (kaçırılmış aşama geriye dönük gönderilmez) ve fatura vadesi (due_at, gerçek
--     iptal anı) henüz gelmemiş; RENEWAL: dönem bitti, vade (askıya alma) henüz gelmedi, deneme değil → tek "RENEWAL_HELPER"
--   * aynı faturaya iki kurtarma e-postası arası en az p_min_gap_minutes
CREATE OR REPLACE FUNCTION billing_recovery_claim(
    p_limit integer DEFAULT 10, p_initial_minutes integer[] DEFAULT ARRAY[60, 1440, 2400],
    p_min_gap_minutes integer DEFAULT 240, p_renewal_helper boolean DEFAULT true
)
RETURNS TABLE (out_invoice_id uuid, out_notice text, out_stage integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;
    RETURN QUERY
    WITH base AS (
        SELECT i.id AS invoice_id, i.billing_kind, i.issued_at, i.due_at, i.period_start,
               EXTRACT(EPOCH FROM (NOW() - i.issued_at)) / 60.0 AS age_min,
               u.email AS email,
               EXISTS (SELECT 1 FROM newsletter_opt_outs o WHERE o.email = lower(btrim(u.email))) AS opted_out
        FROM invoices i
        JOIN services s ON s.id = i.service_id
        JOIN users u ON u.id = i.user_id
        WHERE i.status = 'UNPAID' AND i.total > 0 AND NOT i.is_sandbox AND NOT s.is_sandbox
          AND s.status NOT IN ('SUSPENDED', 'CANCELLED', 'TERMINATED')
          AND u.status = 'ACTIVE' AND u.email_verified IS TRUE AND u.role = 'user'
          AND i.issued_at > NOW() - INTERVAL '30 days'
          AND NOT EXISTS (
              SELECT 1 FROM auth_mail_suppressions m
              WHERE m.email_hash = encode(sha256(convert_to(lower(btrim(u.email)), 'UTF8')), 'hex'))
          AND NOT EXISTS (
              SELECT 1 FROM billing_notices n
              WHERE n.invoice_id = i.id AND n.audience = 'CUSTOMER' AND n.outcome IN ('SENT', 'CLAIMED', 'OUTBOX_RETRY')
                AND n.last_attempt_at > NOW() - make_interval(mins => GREATEST(0, p_min_gap_minutes)))
    ),
    staged AS (
        SELECT b.*,
               CASE
                   WHEN b.billing_kind = 'INITIAL' AND b.due_at > NOW() THEN
                       (SELECT max(k) FROM generate_subscripts(p_initial_minutes, 1) AS k WHERE b.age_min >= p_initial_minutes[k])
                   ELSE NULL
               END AS stage_no
        FROM base b
    ),
    picked AS (
        SELECT st.invoice_id,
               CASE WHEN st.billing_kind = 'INITIAL' THEN 'RECOVERY_INITIAL_' || st.stage_no::text ELSE 'RENEWAL_HELPER' END AS notice,
               COALESCE(st.stage_no, 0) AS stage_no
        FROM staged st
        WHERE (st.billing_kind = 'INITIAL' AND st.stage_no IS NOT NULL
               AND (st.stage_no >= 2 AND NOT st.opted_out
                    OR st.stage_no = 1 AND NOT EXISTS (
                        SELECT 1 FROM payment_attempts pa
                        WHERE pa.invoice_id = st.invoice_id AND pa.status = 'PENDING' AND pa.created_at > NOW() - INTERVAL '20 minutes')))
           OR (p_renewal_helper AND st.billing_kind = 'RENEWAL' AND st.period_start IS NOT NULL
               AND st.period_start <= NOW() AND st.due_at > NOW()
               AND EXISTS (SELECT 1 FROM invoices x JOIN services sv ON sv.id = x.service_id
                           WHERE x.id = st.invoice_id AND sv.status = 'ACTIVE' AND sv.is_trial IS NOT TRUE))
    ),
    todo AS (
        SELECT p.* FROM picked p
        WHERE NOT EXISTS (
            SELECT 1 FROM billing_notices n
            WHERE n.dedupe_key = 'inv:' || p.invoice_id::text || ':' || p.notice
              AND NOT (n.attempts < 3 AND n.outcome = 'CLAIMED' AND n.last_attempt_at <= NOW() - INTERVAL '30 minutes'))
        ORDER BY p.invoice_id
        LIMIT greatest(1, least(COALESCE(p_limit, 10), 50))
    ),
    claimed AS (
        INSERT INTO billing_notices AS n (dedupe_key, invoice_id, audience, notice, outcome)
        SELECT 'inv:' || t.invoice_id::text || ':' || t.notice, t.invoice_id, 'CUSTOMER', t.notice, 'CLAIMED'
        FROM todo t
        ON CONFLICT (dedupe_key) DO UPDATE
            SET outcome = 'CLAIMED', attempts = n.attempts + 1, last_attempt_at = NOW()
            WHERE n.attempts < 3 AND n.outcome = 'CLAIMED' AND n.last_attempt_at <= NOW() - INTERVAL '30 minutes'
        RETURNING n.invoice_id, n.notice
    )
    SELECT t.invoice_id, t.notice, t.stage_no
    FROM todo t JOIN claimed c ON c.invoice_id = t.invoice_id AND c.notice = t.notice;
END;
$$;

-- Yeniden deneme anında aynı uygunluk kuralları (billing_recovery_claim ile aynı koşullar; zamanlama/aralık hariç).
-- Askıya alma faturayı UNPAID bırakır; bu yüzden yalnız fatura/hesap durumu yetmez, hizmet durumu ve vade de denetlenir.
CREATE OR REPLACE FUNCTION billing_recovery_eligible(p_invoice_id uuid, p_notice text, p_renewal_helper boolean DEFAULT true)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE ok boolean;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;
    SELECT (
        i.status = 'UNPAID' AND i.total > 0 AND NOT i.is_sandbox AND NOT s.is_sandbox
        AND s.status NOT IN ('SUSPENDED', 'CANCELLED', 'TERMINATED')
        AND u.status = 'ACTIVE' AND u.email_verified IS TRUE AND u.role = 'user'
        AND i.due_at > NOW()
        AND NOT EXISTS (SELECT 1 FROM auth_mail_suppressions m
                        WHERE m.email_hash = encode(sha256(convert_to(lower(btrim(u.email)), 'UTF8')), 'hex'))
        AND CASE
            WHEN p_notice = 'RENEWAL_HELPER' THEN
                p_renewal_helper AND i.billing_kind = 'RENEWAL' AND i.period_start IS NOT NULL AND i.period_start <= NOW()
                AND s.status = 'ACTIVE' AND s.is_trial IS NOT TRUE
            WHEN p_notice IN ('RECOVERY_INITIAL_1', 'RECOVERY_INITIAL_2', 'RECOVERY_INITIAL_3') THEN
                i.billing_kind = 'INITIAL'
                AND (p_notice = 'RECOVERY_INITIAL_1' OR NOT EXISTS (SELECT 1 FROM newsletter_opt_outs o WHERE o.email = lower(btrim(u.email))))
            ELSE false END
    ) INTO ok
    FROM invoices i JOIN services s ON s.id = i.service_id JOIN users u ON u.id = i.user_id
    WHERE i.id = p_invoice_id;
    RETURN COALESCE(ok, false);
END;
$$;
REVOKE ALL ON FUNCTION billing_recovery_eligible(uuid, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_recovery_eligible(uuid, text, boolean) TO hosting_app;

REVOKE ALL ON FUNCTION billing_notice_claim(text, uuid, text, text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing_notice_finish(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing_notice_context(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing_owner_events_due(integer, integer, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing_recovery_claim(integer, integer[], integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_notice_claim(text, uuid, text, text, integer, integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION billing_notice_finish(text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION billing_notice_context(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION billing_owner_events_due(integer, integer, uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION billing_recovery_claim(integer, integer[], integer, boolean) TO hosting_app;

-- 3) Geçmiş satırları "bildirildi" say: bu dağıtımdan önceki faturalar için sahibe/müşteriye toplu e-posta gitmesin.
--    Yalnız ilk uygulamada çalışır (işaret satırı); genç faturalar (henüz eşiği geçmemiş) normal akışa girer.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM billing_notices WHERE dedupe_key = 'migration:238:backfill') THEN RETURN; END IF;

    INSERT INTO billing_notices (dedupe_key, invoice_id, audience, notice, outcome)
    SELECT 'inv:' || i.id::text || ':OWNER_CREATED', i.id, 'OWNER', 'OWNER_CREATED', 'BACKFILLED'
    FROM invoices i WHERE i.billing_kind = 'INITIAL' ON CONFLICT DO NOTHING;

    INSERT INTO billing_notices (dedupe_key, invoice_id, audience, notice, outcome)
    SELECT 'inv:' || i.id::text || ':OWNER_PAID', i.id, 'OWNER', 'OWNER_PAID', 'BACKFILLED'
    FROM invoices i WHERE i.status = 'PAID' ON CONFLICT DO NOTHING;

    -- İlk çalıştırma kesiti: dağıtımdan ÖNCE var olan hiçbir UNPAID faturaya sahip "ödenmedi" ya da müşteri kurtarma e-postası gitmez
    -- (yaşı/vadesi ne olursa olsun). Yalnızca bu migration'dan sonra kesilen faturalar diziye girer.
    INSERT INTO billing_notices (dedupe_key, invoice_id, audience, notice, outcome)
    SELECT 'inv:' || i.id::text || ':OWNER_FAILED', i.id, 'OWNER', 'OWNER_FAILED', 'BACKFILLED'
    FROM invoices i
    WHERE i.status = 'UNPAID'
    ON CONFLICT DO NOTHING;

    INSERT INTO billing_notices (dedupe_key, invoice_id, audience, notice, outcome)
    SELECT 'inv:' || i.id::text || ':' || n.notice, i.id, 'CUSTOMER', n.notice, 'BACKFILLED'
    FROM invoices i
    CROSS JOIN (VALUES ('RECOVERY_INITIAL_1'), ('RECOVERY_INITIAL_2'), ('RECOVERY_INITIAL_3'), ('RENEWAL_HELPER')) AS n(notice)
    WHERE i.status = 'UNPAID'
    ON CONFLICT DO NOTHING;

    INSERT INTO billing_notices (dedupe_key, audience, notice, outcome)
    VALUES ('migration:238:backfill', 'SYSTEM', 'MIGRATION_MARKER', 'BACKFILLED');
END $$;

RESET lock_timeout;
