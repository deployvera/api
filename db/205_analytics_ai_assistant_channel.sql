-- 205 — Kayıt kaynağı kovalarına `ai_assistant` eklenir: yapay zekâ asistanlarının önerisiyle gelen kayıtlar
-- (ChatGPT, Perplexity, Meta AI, Grok, Gemini, Copilot, DeepSeek) "Diğer yönlendiren" içinde kayboluyordu (2026-11-29).
-- Alan adları panelin listesiyle aynıdır (user-panel app/marketing/ai-referrers.ts); kaynak sütununda hem kısa ad
-- ("meta-ai") hem de liste eklenmeden önce yazılmış ham alan adı ("l.meta.ai") bulunabildiği için ikisine de bakılır.
-- claude.ai bilerek `mcp_directory` kovasında kalır (MCP / Claude dizini; mevcut raporlarla süreklilik).
-- Asistan kovası Google'dan önce gelir: gemini.google.com "google" sayılmaz. İmza değişmediği için CREATE OR REPLACE yeterlidir.
CREATE OR REPLACE FUNCTION analytics_channel(p_source text, p_medium text, p_referrer_host text, p_has_row boolean DEFAULT true) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
    SELECT CASE
        WHEN NOT COALESCE(p_has_row, false) THEN 'unknown'
        WHEN lower(COALESCE(p_source, '')) IN ('x', 'twitter', 't.co', 'x.com', 'twitter.com')
             OR lower(COALESCE(p_referrer_host, '')) ~ '(^|\.)(twitter\.com|x\.com|t\.co)$' THEN 'x'
        WHEN lower(COALESCE(p_source, '')) ~ 'linkedin|lnkd'
             OR lower(COALESCE(p_referrer_host, '')) ~ '(^|\.)(linkedin\.com|lnkd\.in)$' THEN 'linkedin'
        WHEN lower(btrim(COALESCE(p_source, ''))) IN ('chatgpt', 'perplexity', 'meta-ai', 'grok', 'gemini', 'copilot', 'deepseek')
             OR lower(btrim(COALESCE(p_source, ''))) ~ '(^|\.)(chatgpt\.com|chat\.openai\.com|perplexity\.ai|meta\.ai|grok\.com|x\.ai|gemini\.google\.com|copilot\.microsoft\.com|chat\.deepseek\.com)$'
             OR lower(btrim(COALESCE(p_referrer_host, ''))) ~ '(^|\.)(chatgpt\.com|chat\.openai\.com|perplexity\.ai|meta\.ai|grok\.com|x\.ai|gemini\.google\.com|copilot\.microsoft\.com|chat\.deepseek\.com)$' THEN 'ai_assistant'
        WHEN lower(COALESCE(p_source, '')) ~ '(mcp|claude|anthropic|smithery|glama|pulsemcp)'
             OR lower(COALESCE(p_referrer_host, '')) ~ '(^|\.)(claude\.ai|anthropic\.com|smithery\.ai|glama\.ai|mcp\.so|pulsemcp\.com|modelcontextprotocol\.io|mcpservers\.org)$' THEN 'mcp_directory'
        WHEN lower(COALESCE(p_source, '')) IN ('google', 'google.com')
             OR lower(COALESCE(p_referrer_host, '')) ~ '(^|\.)google\.[a-z.]+$' THEN 'google'
        WHEN NULLIF(btrim(COALESCE(p_referrer_host, '')), '') IS NOT NULL
             AND lower(p_referrer_host) !~ '(^|\.)deployvera\.com$' THEN 'other_referral'
        WHEN lower(COALESCE(p_source, 'direct')) NOT IN ('direct', '(direct)', '') THEN 'other_referral'
        ELSE 'direct'
    END;
$$;
