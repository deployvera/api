-- Hesap alan adı altında "taban alt alan adı": projeler <etiket>.<taban>.<alan adı>
-- (ör. musteri1.apps.ajans.com) olarak yayınlanabilir. NULL = doğrudan <etiket>.<alan adı>.
-- Joker CNAME ve joker DNS denetimi *.<taban>.<alan adı> bölgesine taşınır; sahiplik TXT'si
-- _deployvera.<alan adı> olarak kalır. Değer sonradan değiştirilebilir; bağlı projeler
-- mevcut adreslerinde kalır (taşınmaz). Sözleşme: docs/CUSTOM_DOMAINS_DESIGN.md Part E.
-- RLS ve GRANT'lar 138'dekiyle aynı; yeni sütun mevcut tablo ilkelerinin kapsamındadır.

ALTER TABLE account_domains ADD COLUMN IF NOT EXISTS base_label text;

ALTER TABLE account_domains DROP CONSTRAINT IF EXISTS account_domains_base_label_valid;
ALTER TABLE account_domains ADD CONSTRAINT account_domains_base_label_valid CHECK (
    base_label IS NULL OR (
        base_label = lower(base_label)
        AND base_label ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'
        AND base_label NOT IN ('www', '_deployvera')
    )
);
