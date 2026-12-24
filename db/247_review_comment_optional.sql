-- Puan tek başına yeterli: yorum isteğe bağlı (boş olabilir).
-- Belirti: Yeni paneldeki "Bize puan ver" kartı "Yalnız puan yeterli" diyor ama yorumsuz gönderim
-- INVALID_REVIEW ile düşüyordu ("Could not send"). 167'deki fonksiyon yorumda en az 3 karakter istiyordu.
-- Kolon NOT NULL kalır; boş yorum '' olarak saklanır. 167 değiştirilmedi (checksum), fonksiyon burada yeniden tanımlanır.

CREATE OR REPLACE FUNCTION submit_deployment_review(
    p_user_id uuid,
    p_deployment_id uuid,
    p_rating integer,
    p_comment text,
    p_allow_public boolean DEFAULT FALSE
)
RETURNS TABLE (
    review_id uuid,
    rating integer,
    comment text,
    allow_public boolean,
    user_email text,
    user_name text,
    deployment_name text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    clean_comment text := left(trim(COALESCE(p_comment, '')), 1500);
    dep_id uuid;
    dep_name text;
    u_email text;
    u_name text;
    r_id uuid;
BEGIN
    IF app_current_user_id() IS DISTINCT FROM p_user_id THEN
        RAISE EXCEPTION 'FORBIDDEN';
    END IF;
    IF p_rating < 1 OR p_rating > 5 THEN
        RAISE EXCEPTION 'INVALID_REVIEW';
    END IF;

    SELECT d.id, d.name INTO dep_id, dep_name
    FROM deployments d
    WHERE d.user_id = p_user_id
      AND (p_deployment_id IS NULL OR d.id = p_deployment_id)
    ORDER BY (d.status = 'LIVE') DESC, d.created_at ASC
    LIMIT 1;

    INSERT INTO deployment_reviews (user_id, deployment_id, rating, comment, allow_public)
    VALUES (p_user_id, dep_id, p_rating, clean_comment, COALESCE(p_allow_public, FALSE))
    ON CONFLICT (user_id) DO UPDATE
        SET deployment_id = COALESCE(EXCLUDED.deployment_id, deployment_reviews.deployment_id),
            rating = EXCLUDED.rating,
            comment = EXCLUDED.comment,
            allow_public = EXCLUDED.allow_public,
            updated_at = NOW()
    RETURNING id INTO r_id;

    UPDATE users SET review_prompt_dismissed_at = NULL WHERE id = p_user_id
    RETURNING email, name INTO u_email, u_name;

    RETURN QUERY SELECT
        r_id,
        p_rating,
        clean_comment,
        COALESCE(p_allow_public, FALSE),
        u_email::text,
        u_name::text,
        dep_name::text;
END;
$$;

REVOKE ALL ON FUNCTION submit_deployment_review(uuid, uuid, integer, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION submit_deployment_review(uuid, uuid, integer, text, boolean) TO hosting_app;
