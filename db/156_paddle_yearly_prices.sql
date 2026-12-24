-- 156 — Paddle yıllık fiyat kimliklerini plans tablosuna ekler.
UPDATE plans AS p
SET paddle_yearly_price_id = COALESCE(p.paddle_yearly_price_id, v.yearly_price_id),
    updated_at = NOW()
FROM (VALUES
    ('container-basic',    'pri_01m7wbqv7cpk5mp6xrxg7amvkr'),
    ('container-standard', 'pri_01m7wbq4hhxyd3sckma11r9dzv'),
    ('container-pro',      'pri_01m7wbp88y4hf1kawf2c9jywzy')
) AS v(id, yearly_price_id)
WHERE p.id = v.id;
