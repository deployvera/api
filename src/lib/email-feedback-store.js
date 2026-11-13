import sql from "../config/db.js";

// Provider payloads never enter the database. Only the validated, minimal
// projection from parseSesEvent is accepted here.
export function createEmailFeedbackStore(database = sql) {
  return {
    async record(event) {
      return database.begin(async (tx) => {
        let inserted = 0;
        for (const recipient of event.recipients) {
          const rows = await tx`
            INSERT INTO email_delivery_events
              (event_type, ses_message_id, recipient_hash, provider_feedback_id, sns_message_id,
               happened_at, bounce_type, subtype, smtp_status)
            VALUES (${event.eventType}, ${event.sesMessageId}, ${recipient.hash}, ${event.feedbackId},
                    ${event.snsMessageId}, ${event.happenedAt}, ${event.bounceType},
                    ${event.subtype}, ${recipient.status})
            ON CONFLICT (event_type, ses_message_id, recipient_hash, provider_feedback_id) DO NOTHING
            RETURNING recipient_hash
          `;
          if (rows.length === 0) continue;
          inserted += 1;
          if (event.suppression) {
            await tx`
              INSERT INTO email_suppressions (recipient_hash, reason, happened_at, last_event_at)
              VALUES (${recipient.hash}, ${event.suppression}, ${event.happenedAt}, ${event.happenedAt})
              ON CONFLICT (recipient_hash) DO UPDATE SET
                reason = CASE WHEN email_suppressions.reason = 'COMPLAINT' OR EXCLUDED.reason = 'COMPLAINT'
                         THEN 'COMPLAINT' ELSE 'HARD_BOUNCE' END,
                last_event_at = GREATEST(email_suppressions.last_event_at, EXCLUDED.last_event_at)
            `;
          }
        }
        return inserted;
      });
    },
    async isSuppressed(hash) {
      const rows = await database`SELECT 1 FROM email_suppressions WHERE recipient_hash = ${hash} LIMIT 1`;
      return rows.length > 0;
    },
  };
}

export default createEmailFeedbackStore();
