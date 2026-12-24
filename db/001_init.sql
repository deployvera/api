-- 001 — Temel şema.
-- Not: `phone` ve `social_security_number` burada TEXT; şifreli değer
-- VARCHAR(50)'ye sığmaz (bkz. 002_encryption.sql).

-- Ensure UUID generation function is available
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email VARCHAR(255) UNIQUE NOT NULL,
    password VARCHAR(255) NOT NULL,
    name VARCHAR(100),
    surname VARCHAR(100),
    phone TEXT,
    address TEXT,
    city VARCHAR(100),
    country VARCHAR(100),
    zip VARCHAR(20),
    role VARCHAR(50) DEFAULT 'user',
    status VARCHAR(50) DEFAULT 'PENDING_VERIFICATION',
    birthdate DATE,
    gender VARCHAR(20),
    social_security_number TEXT,
    email_verified BOOLEAN NOT NULL DEFAULT false,
    phone_verified BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

-- Zaman damgaları saat dilimli olmalı. Saat dilimsiz TIMESTAMP okunduğunda
-- uygulama sunucusu onu kendi yerel saati sanar; Postgres UTC, sunucu UTC+3
-- olduğunda kayıt tarihleri üç saat kayar. Mevcut değerler UTC duvar saati
-- olarak yazıldığı için dönüştürmede açıkça UTC diyoruz.
ALTER TABLE users
    ALTER COLUMN created_at TYPE TIMESTAMPTZ USING created_at AT TIME ZONE 'UTC',
    ALTER COLUMN updated_at TYPE TIMESTAMPTZ USING updated_at AT TIME ZONE 'UTC';

-- Durum değerlerini şemada kilitliyoruz; uygulama tarafında yazım hatası
-- yapılırsa sessizce geçmesin.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'users_status_check'
    ) THEN
        ALTER TABLE users ADD CONSTRAINT users_status_check
            CHECK (status IN (
                'PENDING_VERIFICATION', 'ACTIVE', 'SUSPENDED', 'BANNED', 'DELETED'
            ));
    END IF;
END
$$;
