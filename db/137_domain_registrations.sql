-- Alan adı kaydı (registrar: Domain Name API). Sözleşme: docs/CUSTOM_DOMAINS_DESIGN.md Part B.
--
-- Tutar yalnız domain_tld_prices anlık görüntüsünden gelir; istemci tutar
-- gönderemez. Fatura, kalem ve kayıt satırı tek SECURITY DEFINER fonksiyonda
-- (domain_registration_create) aynı işlemde oluşur. Kayıt, fatura ÖDENDİKTEN
-- sonra faturalama döngüsünde yapılır (kilitli talep + yeniden denemeli).

CREATE TABLE domain_tld_prices (
    tld            text NOT NULL
        CHECK (tld ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)?$'),
    currency       char(3) NOT NULL CHECK (currency IN ('TRY', 'USD', 'EUR')),
    register_price numeric(12, 2) NOT NULL CHECK (register_price > 0),
    renew_price    numeric(12, 2) NOT NULL CHECK (renew_price > 0),
    active         boolean NOT NULL DEFAULT true,
    updated_by     uuid REFERENCES users(id) ON DELETE SET NULL,
    updated_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tld, currency)
);

CREATE TABLE domain_registrations (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id        uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    domain         text NOT NULL CHECK (
        domain = lower(domain) AND length(domain) <= 253
        AND domain ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$'
    ),
    tld            text NOT NULL,
    status         text NOT NULL DEFAULT 'PENDING_PAYMENT' CHECK (status IN (
        'PENDING_PAYMENT', 'REGISTERING', 'ACTIVE', 'FAILED', 'CANCELLED', 'EXPIRED'
    )),
    years          integer NOT NULL CHECK (years BETWEEN 1 AND 5),
    currency       char(3) NOT NULL CHECK (currency IN ('TRY', 'USD', 'EUR')),
    -- Yıllık, KDV hariç anlık görüntü (satış anındaki domain_tld_prices).
    register_price numeric(12, 2) NOT NULL CHECK (register_price > 0),
    renew_price    numeric(12, 2) NOT NULL CHECK (renew_price > 0),
    invoice_id     uuid REFERENCES invoices(id) ON DELETE RESTRICT,
    deployment_id  uuid REFERENCES deployments(id) ON DELETE SET NULL,
    include_www    boolean NOT NULL DEFAULT true,
    registrar      text,
    registrar_ref  text,
    expires_at     timestamptz,
    attempts       integer NOT NULL DEFAULT 0,
    failure_code   text,
    -- REGISTERING iken: bir sonraki deneme / çalışan işçinin kira süresi.
    next_attempt_at timestamptz,
    -- Alan adı hazır olduktan sonra projeye bağlama denemeleri (DNS yayılımı sürer).
    bound_at       timestamptz,
    bind_attempts  integer NOT NULL DEFAULT 0,
    bind_next_at   timestamptz,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Bir alan adının iki canlı kaydı olamaz (yalnız CANCELLED/EXPIRED serbest bırakır).
CREATE UNIQUE INDEX domain_registrations_live_domain
    ON domain_registrations (domain)
    -- FAILED satır ödenmiş bir siparişi temsil eder: yönetici iade/yeniden deneme
    -- kararı verene kadar ad başka bir siparişe açılmaz.
    WHERE status NOT IN ('CANCELLED', 'EXPIRED');
CREATE INDEX domain_registrations_user_idx ON domain_registrations (user_id, created_at DESC);
CREATE INDEX domain_registrations_work_idx ON domain_registrations (status, next_attempt_at)
    WHERE status IN ('PENDING_PAYMENT', 'REGISTERING');
CREATE INDEX domain_registrations_bind_idx ON domain_registrations (bind_next_at)
    WHERE status = 'ACTIVE' AND deployment_id IS NOT NULL AND bound_at IS NULL;

ALTER TABLE domain_tld_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE domain_registrations ENABLE ROW LEVEL SECURITY;

-- Müşteri yalnız satışa açık fiyatları görür; yazma yalnız yönetici fonksiyonuyla.
CREATE POLICY domain_tld_prices_read ON domain_tld_prices
    FOR SELECT TO hosting_app
    USING (active);

CREATE POLICY domain_registrations_own ON domain_registrations
    FOR SELECT TO hosting_app
    USING (user_id = app_current_user_id());

REVOKE ALL ON domain_tld_prices, domain_registrations FROM PUBLIC, hosting_app;
GRANT SELECT ON domain_tld_prices, domain_registrations TO hosting_app;

-- ------------------------------------------------------------ sipariş ----

-- Fatura + kalem + kayıt tek işlemde. Çağıran withUser içinde olmalı
-- (app.user_id); tutar fiyat tablosundan hesaplanır.
CREATE FUNCTION domain_registration_create(
    p_user_id uuid,
    p_domain text,
    p_years integer,
    p_currency text,
    p_deployment_id uuid,
    p_include_www boolean,
    p_tax_rate numeric,
    p_description text
)
RETURNS TABLE (out_registration_id uuid, out_invoice_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
    v_domain text := lower(p_domain);
    price domain_tld_prices;
    sub numeric(12, 2);
    tax numeric(12, 2);
    inv_id uuid;
    reg_id uuid;
BEGIN
    IF p_user_id IS DISTINCT FROM app_current_user_id() THEN
        RAISE EXCEPTION 'DOMAIN_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p_user_id AND u.status = 'ACTIVE') THEN
        RAISE EXCEPTION 'DOMAIN_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_years IS NULL OR p_years NOT BETWEEN 1 AND 5 THEN
        RAISE EXCEPTION 'DOMAIN_INVALID' USING ERRCODE = '22023';
    END IF;

    -- En uzun eşleşen satış eki; kalan kısım tek etiket olmalı (kaydedilebilir ad).
    SELECT p.* INTO price
    FROM domain_tld_prices p
    WHERE p.currency = p_currency AND p.active
      AND v_domain LIKE '%.' || p.tld
      AND position('.' IN left(v_domain, length(v_domain) - length(p.tld) - 1)) = 0
      AND length(v_domain) - length(p.tld) - 1 >= 1
    ORDER BY length(p.tld) DESC
    LIMIT 1;
    IF price.tld IS NULL THEN
        RAISE EXCEPTION 'DOMAIN_NOT_SOLD' USING ERRCODE = '22023';
    END IF;

    sub := round(price.register_price * p_years, 2);
    tax := round(sub * p_tax_rate / 100, 2);

    INSERT INTO invoices (
        user_id, service_id, number, status, currency,
        subtotal, tax_rate, tax_amount, total,
        period_start, period_end, due_at, billing_kind
    )
    VALUES (
        p_user_id, NULL, next_invoice_number(), 'UNPAID', price.currency,
        sub, p_tax_rate, tax, sub + tax,
        now(), now() + (p_years::text || ' years')::interval,
        now() + interval '48 hours', 'INITIAL'
    )
    RETURNING invoices.id INTO inv_id;

    INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price, total)
    VALUES (inv_id, p_description, 1, sub, sub);

    BEGIN
        INSERT INTO domain_registrations (
            user_id, domain, tld, status, years, currency,
            register_price, renew_price, invoice_id, deployment_id, include_www
        )
        VALUES (
            p_user_id, v_domain, price.tld, 'PENDING_PAYMENT', p_years, price.currency,
            price.register_price, price.renew_price, inv_id, p_deployment_id, COALESCE(p_include_www, true)
        )
        RETURNING id INTO reg_id;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'DOMAIN_REGISTRATION_EXISTS' USING ERRCODE = '23505';
    END;

    out_registration_id := reg_id;
    out_invoice_id := inv_id;
    RETURN NEXT;
END;
$$;

-- ------------------------------------------------------- faturalama döngüsü ----

-- Ödenmiş siparişleri (ve kira süresi dolan REGISTERING satırlarını) kilitleyip
-- işçiye verir. Başka bir işçi aynı satırı SKIP LOCKED ile atlar.
CREATE FUNCTION domain_registration_claim(
    p_limit integer DEFAULT 10,
    p_max_attempts integer DEFAULT 5,
    p_lease_seconds integer DEFAULT 900
)
RETURNS TABLE (
    reg_id uuid, reg_user_id uuid, reg_domain text, reg_years integer,
    reg_deployment_id uuid, reg_include_www boolean, reg_attempts integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
    -- İşçi çöktü ve deneme hakkı bitti: yönetici incelemesine bırak.
    UPDATE domain_registrations r
    SET status = 'FAILED', failure_code = COALESCE(r.failure_code, 'ATTEMPTS_EXHAUSTED'),
        next_attempt_at = NULL, updated_at = now()
    WHERE r.status = 'REGISTERING' AND r.attempts >= p_max_attempts AND r.next_attempt_at <= now();

    RETURN QUERY
    WITH due AS (
        SELECT r.id
        FROM domain_registrations r
        JOIN invoices i ON i.id = r.invoice_id
        WHERE (r.status = 'PENDING_PAYMENT' AND i.status = 'PAID')
           OR (r.status = 'REGISTERING' AND r.attempts < p_max_attempts AND r.next_attempt_at <= now())
        ORDER BY r.created_at
        LIMIT GREATEST(p_limit, 1)
        FOR UPDATE OF r SKIP LOCKED
    )
    UPDATE domain_registrations r
    SET status = 'REGISTERING', attempts = r.attempts + 1,
        next_attempt_at = now() + make_interval(secs => p_lease_seconds),
        updated_at = now()
    FROM due
    WHERE r.id = due.id
    RETURNING r.id, r.user_id, r.domain, r.years, r.deployment_id, r.include_www, r.attempts;
END;
$$;

CREATE FUNCTION domain_registration_complete(
    p_id uuid, p_registrar text, p_ref text, p_expires_at timestamptz
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE changed uuid;
BEGIN
    UPDATE domain_registrations
    SET status = 'ACTIVE', registrar = p_registrar, registrar_ref = p_ref,
        expires_at = p_expires_at, failure_code = NULL, next_attempt_at = NULL,
        bind_next_at = CASE WHEN deployment_id IS NOT NULL THEN now() END,
        updated_at = now()
    WHERE id = p_id AND status = 'REGISTERING'
    RETURNING id INTO changed;
    RETURN changed IS NOT NULL;
END;
$$;

-- p_retry_in_seconds NULL: tekrar denemeyin anlamı yok (FAILED). Aksi hâlde
-- hak bitmediyse REGISTERING kalır ve gecikmeyle yeniden denenir.
CREATE FUNCTION domain_registration_fail(
    p_id uuid, p_code text, p_retry_in_seconds integer, p_max_attempts integer DEFAULT 5
)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE result text;
BEGIN
    UPDATE domain_registrations r
    SET failure_code = left(p_code, 80),
        status = CASE WHEN p_retry_in_seconds IS NULL OR r.attempts >= p_max_attempts
                      THEN 'FAILED' ELSE 'REGISTERING' END,
        next_attempt_at = CASE WHEN p_retry_in_seconds IS NULL OR r.attempts >= p_max_attempts
                               THEN NULL ELSE now() + make_interval(secs => p_retry_in_seconds) END,
        updated_at = now()
    WHERE r.id = p_id AND r.status = 'REGISTERING'
    RETURNING r.status INTO result;
    RETURN result;
END;
$$;

-- Fatura iptal/iade edildiyse ya da vadesi geçip ödenmediyse sipariş kapanır.
-- Fatura kilidi invoice_mark_paid ile aynı: eşzamanlı ödeme güvenle kazanır.
CREATE FUNCTION domain_registration_cancel_unpaid()
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
    rec record;
    inv invoices;
    total integer := 0;
BEGIN
    FOR rec IN
        SELECT r.id AS reg_id, r.invoice_id AS inv_id
        FROM domain_registrations r
        WHERE r.status = 'PENDING_PAYMENT' AND r.invoice_id IS NOT NULL
        ORDER BY r.created_at
    LOOP
        SELECT * INTO inv FROM invoices WHERE id = rec.inv_id FOR UPDATE;
        IF inv.status IN ('CANCELLED', 'REFUNDED') THEN
            UPDATE domain_registrations SET status = 'CANCELLED', updated_at = now()
            WHERE id = rec.reg_id AND status = 'PENDING_PAYMENT';
            total := total + 1;
        ELSIF inv.status = 'UNPAID' AND inv.due_at <= now() THEN
            UPDATE invoices SET status = 'CANCELLED', cancelled_at = now(), updated_at = now()
            WHERE id = inv.id;
            UPDATE domain_registrations SET status = 'CANCELLED', updated_at = now()
            WHERE id = rec.reg_id AND status = 'PENDING_PAYMENT';
            total := total + 1;
        END IF;
    END LOOP;
    RETURN total;
END;
$$;

CREATE FUNCTION domain_registration_mark_expired()
RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
    WITH changed AS (
        UPDATE domain_registrations SET status = 'EXPIRED', updated_at = now()
        WHERE status = 'ACTIVE' AND expires_at IS NOT NULL AND expires_at <= now()
        RETURNING 1
    )
    SELECT count(*)::integer FROM changed;
$$;

-- Hazır alan adlarını projeye bağlama: DNS yayılımı için gecikmeli, sınırlı deneme.
CREATE FUNCTION domain_registration_bind_claim(
    p_limit integer DEFAULT 10,
    p_max_attempts integer DEFAULT 12,
    p_lease_seconds integer DEFAULT 600
)
RETURNS TABLE (
    reg_id uuid, reg_user_id uuid, reg_domain text,
    reg_deployment_id uuid, reg_include_www boolean, reg_bind_attempts integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
    RETURN QUERY
    WITH due AS (
        SELECT r.id FROM domain_registrations r
        WHERE r.status = 'ACTIVE' AND r.deployment_id IS NOT NULL AND r.bound_at IS NULL
          AND r.bind_attempts < p_max_attempts AND r.bind_next_at <= now()
        ORDER BY r.bind_next_at
        LIMIT GREATEST(p_limit, 1)
        FOR UPDATE OF r SKIP LOCKED
    )
    UPDATE domain_registrations r
    SET bind_attempts = r.bind_attempts + 1,
        bind_next_at = now() + make_interval(secs => p_lease_seconds),
        updated_at = now()
    FROM due
    WHERE r.id = due.id
    RETURNING r.id, r.user_id, r.domain, r.deployment_id, r.include_www, r.bind_attempts;
END;
$$;

CREATE FUNCTION domain_registration_bind_result(
    p_id uuid, p_bound boolean, p_retry_in_seconds integer
)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
    UPDATE domain_registrations
    SET bound_at = CASE WHEN p_bound THEN now() END,
        bind_next_at = CASE WHEN p_bound OR p_retry_in_seconds IS NULL THEN NULL
                            ELSE now() + make_interval(secs => p_retry_in_seconds) END,
        updated_at = now()
    WHERE id = p_id AND status = 'ACTIVE';
$$;

-- ------------------------------------------------------------- yönetici ----

CREATE FUNCTION domain_admin_guard(p_admin_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
BEGIN
    IF lower(COALESCE((SELECT role FROM users WHERE id = p_admin_id), '')) <> 'admin' THEN
        RAISE EXCEPTION 'ADMIN_REQUIRED';
    END IF;
END;
$$;

CREATE FUNCTION admin_list_domain_prices(p_admin_id uuid)
RETURNS SETOF domain_tld_prices
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
BEGIN
    PERFORM domain_admin_guard(p_admin_id);
    RETURN QUERY SELECT * FROM domain_tld_prices ORDER BY tld, currency;
END;
$$;

CREATE FUNCTION admin_set_domain_price(
    p_admin_id uuid, p_tld text, p_currency text,
    p_register numeric, p_renew numeric, p_active boolean
)
RETURNS domain_tld_prices
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE result domain_tld_prices;
BEGIN
    PERFORM domain_admin_guard(p_admin_id);
    INSERT INTO domain_tld_prices (tld, currency, register_price, renew_price, active, updated_by, updated_at)
    VALUES (lower(p_tld), p_currency, p_register, p_renew, COALESCE(p_active, true), p_admin_id, now())
    ON CONFLICT (tld, currency) DO UPDATE
        SET register_price = EXCLUDED.register_price, renew_price = EXCLUDED.renew_price,
            active = EXCLUDED.active, updated_by = EXCLUDED.updated_by, updated_at = now()
    RETURNING * INTO result;
    RETURN result;
END;
$$;

CREATE FUNCTION admin_list_domain_registrations(
    p_admin_id uuid, p_limit integer DEFAULT 100, p_status text DEFAULT NULL
)
RETURNS TABLE (
    id uuid, user_id uuid, user_email text, domain text, status text, years integer,
    currency text, register_price numeric, invoice_id uuid, invoice_number text,
    invoice_status text, total numeric, deployment_id uuid, registrar_ref text,
    expires_at timestamptz, attempts integer, failure_code text,
    bound_at timestamptz, created_at timestamptz, updated_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
BEGIN
    PERFORM domain_admin_guard(p_admin_id);
    RETURN QUERY
    SELECT r.id, r.user_id, u.email::text, r.domain, r.status, r.years,
           r.currency::text, r.register_price, r.invoice_id, i.number::text,
           i.status::text, i.total, r.deployment_id, r.registrar_ref,
           r.expires_at, r.attempts, r.failure_code, r.bound_at, r.created_at, r.updated_at
    FROM domain_registrations r
    JOIN users u ON u.id = r.user_id
    LEFT JOIN invoices i ON i.id = r.invoice_id
    WHERE p_status IS NULL OR r.status = p_status
    ORDER BY r.created_at DESC
    LIMIT GREATEST(LEAST(p_limit, 500), 1);
END;
$$;

-- Yalnız ÖDENMİŞ FAILED kayıt yeniden kuyruğa alınır.
CREATE FUNCTION admin_retry_domain_registration(p_admin_id uuid, p_id uuid)
RETURNS domain_registrations
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE result domain_registrations;
BEGIN
    PERFORM domain_admin_guard(p_admin_id);
    BEGIN
        UPDATE domain_registrations r
        SET status = 'REGISTERING', attempts = 0, failure_code = NULL,
            next_attempt_at = now(), updated_at = now()
        WHERE r.id = p_id AND r.status = 'FAILED'
          AND EXISTS (SELECT 1 FROM invoices i WHERE i.id = r.invoice_id AND i.status = 'PAID')
        RETURNING * INTO result;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'DOMAIN_REGISTRATION_EXISTS' USING ERRCODE = '23505';
    END;
    IF result.id IS NULL THEN
        RAISE EXCEPTION 'DOMAIN_REGISTRATION_NOT_RETRYABLE' USING ERRCODE = '22023';
    END IF;
    RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION
    domain_registration_create(uuid, text, integer, text, uuid, boolean, numeric, text),
    domain_registration_claim(integer, integer, integer),
    domain_registration_complete(uuid, text, text, timestamptz),
    domain_registration_fail(uuid, text, integer, integer),
    domain_registration_cancel_unpaid(),
    domain_registration_mark_expired(),
    domain_registration_bind_claim(integer, integer, integer),
    domain_registration_bind_result(uuid, boolean, integer),
    domain_admin_guard(uuid),
    admin_list_domain_prices(uuid),
    admin_set_domain_price(uuid, text, text, numeric, numeric, boolean),
    admin_list_domain_registrations(uuid, integer, text),
    admin_retry_domain_registration(uuid, uuid)
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
    domain_registration_create(uuid, text, integer, text, uuid, boolean, numeric, text),
    domain_registration_claim(integer, integer, integer),
    domain_registration_complete(uuid, text, text, timestamptz),
    domain_registration_fail(uuid, text, integer, integer),
    domain_registration_cancel_unpaid(),
    domain_registration_mark_expired(),
    domain_registration_bind_claim(integer, integer, integer),
    domain_registration_bind_result(uuid, boolean, integer),
    admin_list_domain_prices(uuid),
    admin_set_domain_price(uuid, text, text, numeric, numeric, boolean),
    admin_list_domain_registrations(uuid, integer, text),
    admin_retry_domain_registration(uuid, uuid)
TO hosting_app;
