-- Operasyon logları için 1 yıllık, ekleme-yalnız ve kurcalamaya dayanıklı arşiv.
--
-- Amaç: kötüye kullanım bildirimi veya mahkeme talebi gibi hukuki bir durumda
-- "hangi derleme/dağıtım denemesi, hangi yaşam döngüsü işlemi, kim tarafından,
-- ne zaman, hangi IP'den" sorularına cevap verebilmek. Kayıtlar SIRLARI
-- MASKELENMİŞ metin olarak saklanır (ham log Coolify'da kalır); böylece olay
-- kanıtı korunur ama müşteri sırları ikinci bir yerde yaşamaz.
--
-- Güvenlik modeli:
--   * Tabloya uygulama rolünün hiçbir doğrudan yetkisi yok ve RLS açık
--     (politika yok): müşteri bağlamı başka şeyi okuyamaz. Okuma/yazma yalnız
--     aşağıdaki SECURITY DEFINER fonksiyonlarla ve yalnız sunucu bağlamında
--     (app.user_id yok) yapılır; ek olarak yönetici ucu kapısı uygulamada.
--   * UPDATE ve TRUNCATE hiçbir koşulda yok; DELETE yalnız süresi dolmuş
--     satırlar için purge_expired_log_archive() içinden.
--   * Her satır, kendi chain_key'i (deployment, yoksa kullanıcı, yoksa 'global')
--     içinde bir önceki satırın zincir hash'ine bağlanır. Ortadaki bir satırın
--     değişmesi veya silinmesi doğrulamada görünür. Kuyruğun kesilmesi tek
--     başına zincirle görülmez; dışarıda tutulan baş (head) hash'iyle görülür.
--   * Tablo sahibi/süper kullanıcı tetikleyiciyi kapatabilir: bu "kurcalamaya
--     dayanıklı" değil "kurcalama belli olur" garantisidir (bkz. docs/ops/log-archive.md).
--
-- deployment_id/user_id BİLEREK yabancı anahtar değil: hesap veya dağıtım
-- silindiğinde kanıt silinmemeli.

CREATE TABLE log_archive (
    seq             bigint GENERATED ALWAYS AS IDENTITY,
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    chain_key       text NOT NULL,
    deployment_id   uuid,
    user_id         uuid,
    kind            text NOT NULL CHECK (kind IN ('BUILD', 'LIFECYCLE', 'RUNTIME_SNAPSHOT')),
    source          text NOT NULL CHECK (char_length(source) BETWEEN 1 AND 64),
    -- Coolify derleme kimliği (uuid) veya olay kimliği; (deployment, kind, build_ref) tekildir.
    build_ref       text CHECK (build_ref IS NULL OR char_length(build_ref) <= 200),
    occurred_at     timestamptz NOT NULL,
    -- Maskelenmiş, sıkıştırılmamış metnin bayt boyutu.
    byte_size       integer NOT NULL CHECK (byte_size >= 0),
    -- Sıkıştırma sonrası sınıra sığmak için kesildiyse true (metinde işaret satırı vardır).
    truncated       boolean NOT NULL DEFAULT false,
    content_gzip    bytea NOT NULL CHECK (octet_length(content_gzip) <= 5242880),
    content_sha256  text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
    prev_sha256     text CHECK (prev_sha256 IS NULL OR prev_sha256 ~ '^[0-9a-f]{64}$'),
    chain_sha256    text NOT NULL CHECK (chain_sha256 ~ '^[0-9a-f]{64}$'),
    created_at      timestamptz NOT NULL DEFAULT now(),
    expires_at      timestamptz NOT NULL,
    CONSTRAINT log_archive_expiry_after_creation CHECK (expires_at >= created_at + interval '365 days')
);

CREATE UNIQUE INDEX log_archive_seq_idx ON log_archive (seq);
CREATE INDEX log_archive_chain_idx ON log_archive (chain_key, seq);
CREATE INDEX log_archive_deployment_idx ON log_archive (deployment_id, occurred_at);
CREATE INDEX log_archive_user_idx ON log_archive (user_id, occurred_at);
CREATE INDEX log_archive_expiry_idx ON log_archive (expires_at);
-- Aynı derleme denemesi iki kez arşivlenmez (idempotent yakalama).
CREATE UNIQUE INDEX log_archive_build_ref_idx ON log_archive (deployment_id, kind, build_ref)
    WHERE deployment_id IS NOT NULL AND build_ref IS NOT NULL;

ALTER TABLE log_archive ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON log_archive FROM PUBLIC;
REVOKE ALL ON log_archive FROM hosting_app;

-- ------------------------------------------------------------ yardımcılar ---

CREATE FUNCTION log_archive_chain_key(p_deployment_id uuid, p_user_id uuid)
RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
    SELECT CASE
        WHEN p_deployment_id IS NOT NULL THEN 'deployment:' || p_deployment_id::text
        WHEN p_user_id IS NOT NULL THEN 'user:' || p_user_id::text
        ELSE 'global'
    END;
$$;

-- Zincir hash'i: sürüm etiketi + önceki zincir + içerik hash'i + üst veri; satır
-- sonu ile ayrılmış UTF-8. src/lib/log-archive.js chainHash() ile birebir aynı olmalı.
CREATE FUNCTION log_archive_chain_hash(
    p_prev text, p_content_sha256 text, p_chain_key text, p_kind text, p_source text,
    p_build_ref text, p_occurred_us bigint, p_byte_size integer, p_truncated boolean,
    p_user_id uuid, p_deployment_id uuid
)
RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
    SELECT encode(sha256(convert_to(concat_ws(E'\n',
        'dv-log-archive-v1',
        coalesce(p_prev, ''),
        p_content_sha256,
        p_chain_key,
        p_kind,
        p_source,
        coalesce(p_build_ref, ''),
        p_occurred_us::text,
        p_byte_size::text,
        p_truncated::text,
        coalesce(p_user_id::text, ''),
        coalesce(p_deployment_id::text, '')
    ), 'UTF8')), 'hex');
$$;

CREATE FUNCTION log_archive_occurred_us(p_ts timestamptz)
RETURNS bigint
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
    SELECT floor(extract(epoch FROM p_ts) * 1000000)::bigint;
$$;

-- ----------------------------------------------------------- değişmezlik ---

CREATE FUNCTION log_archive_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF TG_OP = 'DELETE'
       AND current_setting('log_archive.purge', true) = 'on'
       AND OLD.expires_at < now() THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'LOG_ARCHIVE_APPEND_ONLY' USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER log_archive_no_update_delete
    BEFORE UPDATE OR DELETE ON log_archive
    FOR EACH ROW EXECUTE FUNCTION log_archive_guard();
CREATE TRIGGER log_archive_no_truncate
    BEFORE TRUNCATE ON log_archive
    FOR EACH STATEMENT EXECUTE FUNCTION log_archive_guard();

-- ----------------------------------------------------------------- yazma ---

-- Yalnız sunucu işleri için: müşteri bağlamı (app.user_id) taşıyan istek çağıramaz.
CREATE FUNCTION log_archive_append(
    p_deployment_id uuid,
    p_user_id uuid,
    p_kind text,
    p_source text,
    p_build_ref text,
    p_occurred_at timestamptz,
    p_byte_size integer,
    p_truncated boolean,
    p_content_gzip bytea,
    p_content_sha256 text,
    p_retention_days integer DEFAULT 365
)
RETURNS TABLE (entry_id uuid, inserted boolean, chain_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_key text := log_archive_chain_key(p_deployment_id, p_user_id);
    v_prev text;
    v_chain text;
    v_id uuid := gen_random_uuid();
    v_now timestamptz := now();
    v_existing log_archive%ROWTYPE;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'LOG_ARCHIVE_SERVER_ONLY';
    END IF;
    IF p_retention_days IS NULL OR p_retention_days < 365 OR p_retention_days > 3650 THEN
        RAISE EXCEPTION 'INVALID_LOG_ARCHIVE_RETENTION';
    END IF;
    IF p_content_gzip IS NULL OR octet_length(p_content_gzip) > 5242880 THEN
        RAISE EXCEPTION 'LOG_ARCHIVE_ENTRY_TOO_LARGE';
    END IF;
    IF p_content_sha256 IS NULL OR p_content_sha256 !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'INVALID_LOG_ARCHIVE_HASH';
    END IF;

    -- Aynı zincire eşzamanlı yazımlar sıraya girer; seq bu kilidin içinde atanır.
    PERFORM pg_advisory_xact_lock(hashtextextended('log_archive:' || v_key, 0));

    IF p_deployment_id IS NOT NULL AND p_build_ref IS NOT NULL THEN
        SELECT * INTO v_existing FROM log_archive l
        WHERE l.deployment_id = p_deployment_id AND l.kind = p_kind AND l.build_ref = p_build_ref;
        IF FOUND THEN
            RETURN QUERY SELECT v_existing.id, false, v_existing.chain_sha256;
            RETURN;
        END IF;
    END IF;

    SELECT l.chain_sha256 INTO v_prev FROM log_archive l
    WHERE l.chain_key = v_key ORDER BY l.seq DESC LIMIT 1;

    v_chain := log_archive_chain_hash(
        v_prev, p_content_sha256, v_key, p_kind, p_source, p_build_ref,
        log_archive_occurred_us(p_occurred_at), p_byte_size, coalesce(p_truncated, false),
        p_user_id, p_deployment_id
    );

    INSERT INTO log_archive (
        id, chain_key, deployment_id, user_id, kind, source, build_ref, occurred_at,
        byte_size, truncated, content_gzip, content_sha256, prev_sha256, chain_sha256,
        created_at, expires_at
    ) VALUES (
        v_id, v_key, p_deployment_id, p_user_id, p_kind, p_source, p_build_ref, p_occurred_at,
        p_byte_size, coalesce(p_truncated, false), p_content_gzip, p_content_sha256, v_prev, v_chain,
        v_now, v_now + make_interval(days => p_retention_days)
    );
    RETURN QUERY SELECT v_id, true, v_chain;
END;
$$;

-- ---------------------------------------------------------------- okuma ---
-- Yönetici uçları bu fonksiyonları çağırır (kilit + yeniden doğrulama uçta);
-- müşteri bağlamı (app.user_id) varsa hepsi reddeder.

CREATE FUNCTION admin_log_archive_list(
    p_deployment_id uuid DEFAULT NULL,
    p_user_id uuid DEFAULT NULL,
    p_kind text DEFAULT NULL,
    p_from timestamptz DEFAULT NULL,
    p_to timestamptz DEFAULT NULL,
    p_limit integer DEFAULT 100,
    p_offset integer DEFAULT 0
)
RETURNS TABLE (
    id uuid, seq bigint, chain_key text, deployment_id uuid, user_id uuid, kind text,
    source text, build_ref text, occurred_at timestamptz, occurred_us bigint,
    byte_size integer, gzip_size integer, truncated boolean, content_sha256 text,
    prev_sha256 text, chain_sha256 text, created_at timestamptz, expires_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'LOG_ARCHIVE_SERVER_ONLY';
    END IF;
    RETURN QUERY
    SELECT l.id, l.seq, l.chain_key, l.deployment_id, l.user_id, l.kind, l.source, l.build_ref,
           l.occurred_at, log_archive_occurred_us(l.occurred_at), l.byte_size,
           octet_length(l.content_gzip), l.truncated, l.content_sha256, l.prev_sha256,
           l.chain_sha256, l.created_at, l.expires_at
    FROM log_archive l
    WHERE (p_deployment_id IS NULL OR l.deployment_id = p_deployment_id)
      AND (p_user_id IS NULL OR l.user_id = p_user_id)
      AND (p_kind IS NULL OR l.kind = p_kind)
      AND (p_from IS NULL OR l.occurred_at >= p_from)
      AND (p_to IS NULL OR l.occurred_at < p_to)
    ORDER BY l.occurred_at DESC, l.seq DESC
    LIMIT greatest(1, least(p_limit, 500)) OFFSET greatest(0, p_offset);
END;
$$;

CREATE FUNCTION admin_log_archive_get(p_id uuid)
RETURNS TABLE (
    id uuid, seq bigint, chain_key text, deployment_id uuid, user_id uuid, kind text,
    source text, build_ref text, occurred_at timestamptz, occurred_us bigint,
    byte_size integer, truncated boolean, content_gzip bytea, content_sha256 text,
    prev_sha256 text, chain_sha256 text, created_at timestamptz, expires_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'LOG_ARCHIVE_SERVER_ONLY';
    END IF;
    RETURN QUERY
    SELECT l.id, l.seq, l.chain_key, l.deployment_id, l.user_id, l.kind, l.source, l.build_ref,
           l.occurred_at, log_archive_occurred_us(l.occurred_at), l.byte_size, l.truncated,
           l.content_gzip, l.content_sha256, l.prev_sha256, l.chain_sha256, l.created_at, l.expires_at
    FROM log_archive l WHERE l.id = p_id;
END;
$$;

-- Bir zincirin sıralı dilimi (doğrulama/dışa aktarma). Sayfa küçük tutulur:
-- satır başına 5 MB'a kadar içerik taşır.
CREATE FUNCTION admin_log_archive_chain(p_chain_key text, p_after_seq bigint DEFAULT 0, p_limit integer DEFAULT 20)
RETURNS TABLE (
    id uuid, seq bigint, chain_key text, deployment_id uuid, user_id uuid, kind text,
    source text, build_ref text, occurred_at timestamptz, occurred_us bigint,
    byte_size integer, truncated boolean, content_gzip bytea, content_sha256 text,
    prev_sha256 text, chain_sha256 text, created_at timestamptz, expires_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'LOG_ARCHIVE_SERVER_ONLY';
    END IF;
    RETURN QUERY
    SELECT l.id, l.seq, l.chain_key, l.deployment_id, l.user_id, l.kind, l.source, l.build_ref,
           l.occurred_at, log_archive_occurred_us(l.occurred_at), l.byte_size, l.truncated,
           l.content_gzip, l.content_sha256, l.prev_sha256, l.chain_sha256, l.created_at, l.expires_at
    FROM log_archive l
    WHERE l.chain_key = p_chain_key AND l.seq > coalesce(p_after_seq, 0)
    ORDER BY l.seq
    LIMIT greatest(1, least(p_limit, 50));
END;
$$;

-- ------------------------------------------------------------- saklama ---

-- Yalnız süresi dolmuş satırları siler; en fazla 2000 satır döndürür, çağıran
-- sıfıra inene kadar tekrarlar. Sayı = silinen satır adedi.
CREATE FUNCTION purge_expired_log_archive()
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_deleted integer;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'LOG_ARCHIVE_SERVER_ONLY';
    END IF;
    PERFORM set_config('log_archive.purge', 'on', true);
    DELETE FROM log_archive
    WHERE id IN (
        SELECT l.id FROM log_archive l WHERE l.expires_at < now() ORDER BY l.seq LIMIT 2000
    );
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    PERFORM set_config('log_archive.purge', 'off', true);
    RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION log_archive_chain_key(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION log_archive_chain_hash(text, text, text, text, text, text, bigint, integer, boolean, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION log_archive_occurred_us(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION log_archive_append(uuid, uuid, text, text, text, timestamptz, integer, boolean, bytea, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_log_archive_list(uuid, uuid, text, timestamptz, timestamptz, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_log_archive_get(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_log_archive_chain(text, bigint, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION purge_expired_log_archive() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION log_archive_append(uuid, uuid, text, text, text, timestamptz, integer, boolean, bytea, text, integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_log_archive_list(uuid, uuid, text, timestamptz, timestamptz, integer, integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_log_archive_get(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_log_archive_chain(text, bigint, integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION purge_expired_log_archive() TO hosting_app;
