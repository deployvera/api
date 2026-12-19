import { FORWARDED_REPLY, normalizeLang } from "./copy.js";
import { checkReply, looksLikeInjection, stripPii } from "./guardrails.js";

const STYLE_TTL_MS = 60 * 60 * 1000;
const EXAMPLE_MAX = 600;

/**
 * Destek talepleri için otomatik ilk yanıt. Bağımlılıklar enjekte edilir (testte sahte sql/model/mail).
 * Güvenli varsayılan: model hatası, zaman aşımı, bozuk çıktı, enjeksiyon şüphesi ya da kural ihlalinde
 * müşteriye HİÇBİR ŞEY gitmez (ihlalde yalnız sabit devir metni gider) ve talebi insan alır.
 */
export function createSupportAutoReply({ sql, config, callModel, sendReplyMail, sendEscalationMail, log = console, now = Date.now }) {
  let styleCache = { at: 0, examples: [] };

  async function styleExamples() {
    if (!config.styleExamples) return [];
    if (now() - styleCache.at < STYLE_TTL_MS) return styleCache.examples;
    const rows = await sql`SELECT * FROM support_auto_reply_style_examples(${config.styleExamples})`;
    // Yalnız yöneticinin kendi yanıtı (başkasının müşteri metni modele gitmez); enjeksiyon desenli olanlar elenir.
    const examples = rows
      .filter((r) => !looksLikeInjection(r.reply_body))
      .map((r) => ({ reply: stripPii(r.reply_body).slice(0, EXAMPLE_MAX) }))
      .filter((e) => e.reply);
    styleCache = { at: now(), examples };
    return examples;
  }

  const finish = (id, status, cls, reason) => sql`SELECT support_auto_reply_finish(${id}, ${status}, ${cls}, ${reason})`;

  async function handle(messageId) {
    const [ctx] = await sql`SELECT * FROM support_auto_reply_context(${messageId})`;
    if (!ctx) return finish(messageId, "SKIPPED", null, "NO_CONTEXT");
    if (looksLikeInjection(`${ctx.subject}\n${ctx.body}`)) return finish(messageId, "SKIPPED", null, "INJECTION_PATTERN");

    let triage;
    try {
      const [history, examples] = await Promise.all([
        sql`SELECT * FROM admin_get_ticket_messages(${ctx.ticket_id})`,
        styleExamples().catch((error) => { log.warn(`[support-auto-reply] üslup örnekleri alınamadı: ${error.message}`); return []; }),
      ]);
      // Önceki müşteri mesajları da modele gider: onlar da taranır (yük ilk mesajda, zararsız ikinci mesajla gizlenemez).
      if (history.some((m) => m.sender_role === "CUSTOMER" && looksLikeInjection(m.body))) return finish(messageId, "SKIPPED", null, "INJECTION_HISTORY");
      triage = await callModel({ config, ctx, history, examples });
    } catch (error) {
      log.warn(`[support-auto-reply] model çağrısı başarısız (${error?.name ?? "Error"}: ${error?.message}); yanıt gönderilmedi`);
      return finish(messageId, "FAILED", null, `MODEL:${String(error?.message ?? error?.name).slice(0, 80)}`);
    }
    if (triage.injectionSuspected) return finish(messageId, "SKIPPED", triage.class, "INJECTION_MODEL");
    if (triage.class === "ABUSE") return finish(messageId, "SKIPPED", "ABUSE", "ABUSE");

    const lang = normalizeLang(triage.language, normalizeLang(ctx.user_language));
    let escalate = triage.class === "ESCALATE";
    let reason = escalate ? "MODEL_ESCALATE" : "ANSWERED";
    if (!escalate) {
      const verdict = checkReply(triage.reply);
      if (!verdict.ok) { escalate = true; reason = `GUARDRAIL:${verdict.reason}`; }
    }
    const body = escalate ? FORWARDED_REPLY[lang] : triage.reply.trim();
    const status = escalate ? "ESCALATED" : "REPLIED";
    const [{ ok }] = await sql`SELECT support_auto_reply_post(${messageId}, ${body}, ${status}, ${escalate ? "ESCALATE" : "ANSWER"}, ${!escalate}, ${reason}) AS ok`;
    if (!ok) return null; // kilit altında vazgeçildi (insan yanıtladı / yeni mesaj); satır SKIPPED yazıldı

    const ticket = { id: ctx.ticket_id, number: ctx.ticket_number, created_at: ctx.ticket_created_at, department: ctx.department, subject: ctx.subject };
    await sendReplyMail({ to: ctx.user_email, ticket, reply: body, lang, auto: true }).catch((error) => log.error(`[support-auto-reply] müşteri e-postası gönderilemedi: ${error.message}`));
    if (escalate) {
      const fallback = `${ctx.subject}\n${String(ctx.body).slice(0, 400)}`;
      await sendEscalationMail({
        ticket, customerEmail: ctx.user_email,
        summary: triage.summary || fallback,
        nextStep: triage.nextStep || (reason.startsWith("GUARDRAIL") ? "Otomatik yanıt güvenlik kontrolünden geçmedi; talebi elle yanıtlayın." : ""),
      }).catch((error) => log.error(`[support-auto-reply] yönetici devir e-postası gönderilemedi: ${error.message}`));
    }
    return status;
  }

  /** Bir tur: sahiplen → sırayla işle. Bir talebin hatası diğerlerini durdurmaz. */
  async function runOnce() {
    const claimed = await sql`SELECT * FROM support_auto_reply_claim(
      ${config.batch}, ${config.minAgeSeconds}, ${config.maxAgeMinutes}, ${config.maxPerCustomerPerDay}, ${config.since})`;
    let handled = 0;
    for (const { claimed_message_id: id } of claimed) {
      try { await handle(id); handled += 1; } catch (error) {
        log.error(`[support-auto-reply] işlenemedi: ${error?.message}`);
        await finish(id, "FAILED", null, `ERROR:${String(error?.message).slice(0, 80)}`).catch(() => {});
      }
    }
    return { claimed: claimed.length, handled };
  }

  return { runOnce, handle };
}
