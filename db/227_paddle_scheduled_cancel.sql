-- 227 — Paddle aboneliği iptal edilince planlanan iptali hemen kaydeder.
-- Neden: POST /services/:id/cancel yalnız yerel kaydı kapatıyor, Paddle aboneliği açık kalıp kartı çekmeye devam ediyordu
-- (sonraki ödeme hizmeti yeniden ACTIVE yapıyordu). İptal artık önce Paddle'da "dönem sonunda" planlanır; webhook gelene
-- kadar panelin "yenilenmeyecek" göstermesi için planlanan değişiklik burada yerelde işaretlenir (webhook aynı değeri yazar).
-- Geri alma: DROP FUNCTION paddle_mark_scheduled_cancel(text, timestamptz);

CREATE OR REPLACE FUNCTION paddle_mark_scheduled_cancel(p_subscription_id text, p_effective_at timestamptz)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF p_subscription_id IS NULL OR p_subscription_id !~ '^sub_[a-z0-9]+$' OR p_effective_at IS NULL THEN
        RETURN false;
    END IF;
    UPDATE paddle_subscriptions
    SET scheduled_change_action = 'cancel', scheduled_change_at = p_effective_at, updated_at = now()
    WHERE subscription_id = p_subscription_id;
    RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION paddle_mark_scheduled_cancel(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION paddle_mark_scheduled_cancel(text, timestamptz) TO hosting_app;
