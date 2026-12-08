-- 228 — İptalde "kal" teklifi: müşteri başına bir kez, Paddle aboneliğine sınırlı dönemli indirim.
-- Neden: iptale basan müşteriye kolay iptali engellemeden indirim sunulur; teklif kötüye kullanılmasın diye hak müşteri başına bir kez verilir.
-- Satır önce 'pending' yazılır (eşzamanlı çift tıklama güvenliği), Paddle indirimi uygulanınca 'applied' olur; Paddle hata verirse silinir.
-- Geri alma: DROP FUNCTION retention_offer_claim(uuid, uuid, text, text, numeric, integer), retention_offer_confirm(uuid),
--            retention_offer_release(uuid), retention_offer_used(uuid); DROP TABLE retention_offers;

CREATE TABLE IF NOT EXISTS retention_offers (
    user_id         uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    service_id      uuid REFERENCES services(id) ON DELETE SET NULL,
    subscription_id text NOT NULL CHECK (subscription_id ~ '^sub_[a-z0-9]+$'),
    discount_id     text NOT NULL CHECK (discount_id ~ '^dsc_[a-z0-9]+$'),
    percent         numeric(5, 2) NOT NULL CHECK (percent > 0 AND percent < 100),
    intervals       integer NOT NULL CHECK (intervals >= 1),
    status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied')),
    created_at      timestamptz NOT NULL DEFAULT now(),
    applied_at      timestamptz
);
ALTER TABLE retention_offers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE retention_offers FROM PUBLIC, hosting_app;

-- Hak daha önce kullanıldıysa (ya da başka bir istek şu an uyguluyorsa) false döner.
CREATE OR REPLACE FUNCTION retention_offer_used(p_user_id uuid)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
    SELECT EXISTS (SELECT 1 FROM retention_offers WHERE user_id = p_user_id);
$$;

-- Hakkı ayırır. 10 dakikadan eski 'pending' satır (uygulama çöktü) yeniden alınabilir.
CREATE OR REPLACE FUNCTION retention_offer_claim(
    p_user_id uuid, p_service_id uuid, p_subscription_id text, p_discount_id text, p_percent numeric, p_intervals integer
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    INSERT INTO retention_offers (user_id, service_id, subscription_id, discount_id, percent, intervals)
    VALUES (p_user_id, p_service_id, p_subscription_id, p_discount_id, p_percent, p_intervals)
    ON CONFLICT (user_id) DO UPDATE
        SET service_id = EXCLUDED.service_id, subscription_id = EXCLUDED.subscription_id, discount_id = EXCLUDED.discount_id,
            percent = EXCLUDED.percent, intervals = EXCLUDED.intervals, created_at = now()
        WHERE retention_offers.status = 'pending' AND retention_offers.created_at < now() - interval '10 minutes';
    RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION retention_offer_confirm(p_user_id uuid)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
    UPDATE retention_offers SET status = 'applied', applied_at = now() WHERE user_id = p_user_id AND status = 'pending';
$$;

CREATE OR REPLACE FUNCTION retention_offer_release(p_user_id uuid)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
    DELETE FROM retention_offers WHERE user_id = p_user_id AND status = 'pending';
$$;

REVOKE ALL ON FUNCTION retention_offer_used(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION retention_offer_claim(uuid, uuid, text, text, numeric, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION retention_offer_confirm(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION retention_offer_release(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION retention_offer_used(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION retention_offer_claim(uuid, uuid, text, text, numeric, integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION retention_offer_confirm(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION retention_offer_release(uuid) TO hosting_app;
