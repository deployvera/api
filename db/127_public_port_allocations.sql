-- Müşteri uygulamalarına genel IP üzerinde ayrılmış TCP/UDP port yuvası.
-- Host uzlaştırıcısı (scripts/ops/service-public-port-reconciler.sh) bu
-- kayıtlardan DNAT kuralı üretir. DNAT kaynak adresi değiştirmediği için
-- konteyner istemcinin gerçek IP'sini header okumadan görür.
--
-- Yazma yalnız SECURITY DEFINER fonksiyonlarıyla yapılır: havuzdan port
-- seçimi tek bir advisory lock altında, kota ve sahiplik denetimiyle yürür.
--
-- Hizmet kimliği bilerek saklanmaz: dağıtım başka hizmete taşınabilir
-- (deployments.service_id değişir). Sahiplik, kota ve askıya alma her zaman
-- deployments üzerinden güncel hizmete bağlanır.

CREATE TABLE public_port_allocations (
    deployment_id uuid PRIMARY KEY REFERENCES deployments(id) ON DELETE CASCADE,
    public_port integer NOT NULL UNIQUE CHECK (public_port BETWEEN 21000 AND 21999),
    target_port integer NOT NULL CHECK (target_port BETWEEN 1 AND 65535),
    protocol text NOT NULL CHECK (protocol IN ('TCP', 'UDP', 'TCP_UDP')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Bırakılan port bir süre başka müşteriye verilmez; eski oyuncu/istemciler
-- yanlışlıkla yeni sahibin servisine bağlanmasın.
CREATE TABLE public_port_cooldowns (
    public_port integer PRIMARY KEY CHECK (public_port BETWEEN 21000 AND 21999),
    released_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION public_port_record_cooldown() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
    INSERT INTO public_port_cooldowns (public_port, released_at)
    VALUES (OLD.public_port, now())
    ON CONFLICT (public_port) DO UPDATE SET released_at = EXCLUDED.released_at;
    RETURN OLD;
END;
$$;

-- Dağıtım/hizmet silindiğinde CASCADE ile gelen silmeler de beklemeye girer.
CREATE TRIGGER public_port_allocations_cooldown
    AFTER DELETE ON public_port_allocations
    FOR EACH ROW EXECUTE FUNCTION public_port_record_cooldown();

ALTER TABLE public_port_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public_port_cooldowns ENABLE ROW LEVEL SECURITY;

CREATE POLICY public_port_allocations_read
    ON public_port_allocations FOR SELECT TO hosting_app
    USING (EXISTS (
        SELECT 1 FROM deployments d JOIN services s ON s.id = d.service_id
        WHERE d.id = public_port_allocations.deployment_id
          AND (d.user_id = app_current_user_id() OR s.user_id = app_current_user_id() OR service_collaborator_allowed(s.id))
    ));

REVOKE ALL ON public_port_allocations, public_port_cooldowns FROM PUBLIC, hosting_app;
GRANT SELECT ON public_port_allocations TO hosting_app;

-- Erişim: hizmet sahibi, dağıtım sahibi veya etkin ortak yönetici.
CREATE FUNCTION public_port_actor_allowed(p_deployment_id uuid)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM deployments d
        JOIN services s ON s.id = d.service_id
        JOIN users u ON u.id = app_current_user_id() AND u.status = 'ACTIVE'
        WHERE d.id = p_deployment_id
          AND (s.user_id = u.id OR d.user_id = u.id OR service_collaborator_allowed(s.id))
    );
$$;

CREATE FUNCTION public_port_assign(p_deployment_id uuid, p_target_port integer, p_protocol text)
RETURNS TABLE (public_port integer, target_port integer, protocol text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
    dep record;
    owner_active integer;
    chosen integer;
BEGIN
    IF p_target_port IS NULL OR p_target_port NOT BETWEEN 1 AND 65535 THEN
        RAISE EXCEPTION 'PUBLIC_PORT_TARGET_INVALID' USING ERRCODE = '22023';
    END IF;
    IF p_protocol IS NULL OR p_protocol NOT IN ('TCP', 'UDP', 'TCP_UDP') THEN
        RAISE EXCEPTION 'PUBLIC_PORT_PROTOCOL_INVALID' USING ERRCODE = '22023';
    END IF;
    IF NOT public_port_actor_allowed(p_deployment_id) THEN
        RAISE EXCEPTION 'PUBLIC_PORT_NOT_FOUND' USING ERRCODE = '42501';
    END IF;

    -- Tüm havuz seçimleri sıraya girer; iki istek aynı boş portu alamaz.
    PERFORM pg_advisory_xact_lock(hashtext('deployvera.public_port_pool'));

    SELECT d.id, s.user_id AS owner_id, s.status AS service_status,
           COALESCE(d.coolify_resource_kind, 'APPLICATION') AS kind,
           d.exposure, d.build_pack
    INTO dep
    FROM deployments d JOIN services s ON s.id = d.service_id
    WHERE d.id = p_deployment_id
    FOR UPDATE OF d;

    -- Compose uygulamaları coolify ağında tek konteyner olarak bulunamaz.
    IF dep.kind <> 'APPLICATION' OR dep.build_pack = 'dockercompose' THEN
        RAISE EXCEPTION 'PUBLIC_PORT_UNSUPPORTED' USING ERRCODE = '22023';
    END IF;
    -- Özel (PRIVATE) uygulamalar yalnız aynı hizmetten erişilebilir kalmalı.
    IF dep.exposure <> 'PUBLIC' THEN
        RAISE EXCEPTION 'PUBLIC_PORT_PRIVATE' USING ERRCODE = '22023';
    END IF;
    IF dep.service_status NOT IN ('ACTIVE', 'CANCELLED') THEN
        RAISE EXCEPTION 'PUBLIC_PORT_SERVICE_INACTIVE' USING ERRCODE = '22023';
    END IF;

    -- Mevcut yuva: port numarası korunur, yalnız hedef/protokol değişir.
    IF EXISTS (SELECT 1 FROM public_port_allocations a WHERE a.deployment_id = p_deployment_id) THEN
        RETURN QUERY
        UPDATE public_port_allocations a
        SET target_port = p_target_port, protocol = p_protocol, updated_at = now()
        WHERE a.deployment_id = p_deployment_id
        RETURNING a.public_port, a.target_port, a.protocol;
        RETURN;
    END IF;

    SELECT count(*) INTO owner_active
    FROM public_port_allocations a
    JOIN deployments d ON d.id = a.deployment_id
    JOIN services s ON s.id = d.service_id
    WHERE s.user_id = dep.owner_id;
    IF owner_active >= 10 THEN
        RAISE EXCEPTION 'PUBLIC_PORT_QUOTA' USING ERRCODE = '22023';
    END IF;

    SELECT p INTO chosen
    FROM generate_series(21000, 21999) AS p
    WHERE NOT EXISTS (SELECT 1 FROM public_port_allocations a WHERE a.public_port = p)
      AND NOT EXISTS (SELECT 1 FROM public_port_cooldowns c WHERE c.public_port = p AND c.released_at > now() - interval '24 hours')
    ORDER BY p
    LIMIT 1;
    IF chosen IS NULL THEN
        RAISE EXCEPTION 'PUBLIC_PORT_POOL_EXHAUSTED' USING ERRCODE = '53400';
    END IF;

    RETURN QUERY
    INSERT INTO public_port_allocations AS a (deployment_id, public_port, target_port, protocol)
    VALUES (p_deployment_id, chosen, p_target_port, p_protocol)
    RETURNING a.public_port, a.target_port, a.protocol;
END;
$$;

CREATE FUNCTION public_port_release(p_deployment_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT public_port_actor_allowed(p_deployment_id) THEN
        RAISE EXCEPTION 'PUBLIC_PORT_NOT_FOUND' USING ERRCODE = '42501';
    END IF;
    DELETE FROM public_port_allocations WHERE deployment_id = p_deployment_id;
    RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public_port_record_cooldown() FROM PUBLIC;
REVOKE ALL ON FUNCTION public_port_actor_allowed(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public_port_assign(uuid, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public_port_release(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public_port_assign(uuid, integer, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION public_port_release(uuid) TO hosting_app;
