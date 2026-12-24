-- 028 — Fatura iç referansını DeployVera markasına geçir.
--
-- Bu numara henüz e-Arşiv/e-Fatura numarası değil, uygulamanın iç
-- referansıdır. Resmî entegrasyon geldiğinde sağlayıcının numarası
-- `external_number` alanında ayrıca saklanır.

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

    RETURN 'DV-' || current_year || '-' || lpad(seq::text, 4, '0');
END;
$$;

-- DeployVera halka açılmadan önce oluşturulan ve henüz resmî dış numarası
-- bulunmayan test/iç faturaları da aynı marka önekine taşı. Yıl ve sıra
-- korunur; sayaç değişmediği için sonraki numara boşluksuz devam eder.
UPDATE invoices AS legacy
SET number = regexp_replace(legacy.number, '^NMB-', 'DV-')
WHERE legacy.number LIKE 'NMB-%'
  AND legacy.external_number IS NULL
  AND NOT EXISTS (
      SELECT 1
      FROM invoices AS current
      WHERE current.number = regexp_replace(legacy.number, '^NMB-', 'DV-')
  );

REVOKE ALL ON FUNCTION next_invoice_number() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION next_invoice_number() TO hosting_app;
