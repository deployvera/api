import sql from "../config/db.js";
import { checkEmailDomain } from "./email-domain.js";
import {
  sendFirstDeployReviewMail,
  sendFreemiumUpsellMail,
  sendReferralInvitePromptMail,
} from "./mailer.js";

const INTERVAL_MS = 15 * 60 * 1000;
let timer = null;
let inFlight = false;

export function freemiumUpsellConfig(env = process.env) {
  return {
  };
}

export async function deliverFreemiumUpsells({
  db = sql,
  send = sendFreemiumUpsellMail,
  config = freemiumUpsellConfig(),
  checkDomain = checkEmailDomain,
  logger = console,
} = {}) {
  if (!config.enabled) return { claimed: 0, sent: 0 };
  let sent = 0;

  for (const recipient of recipients) {
    let outcome = "FAILED";
    try {
      const domain = await checkDomain(recipient.recipient_email);
      if (!domain.ok) {
        logger.warn(`[freemium-upsell] alan adı posta almıyor (${domain.code})`);
      } else {
        const res = await send({
          to: recipient.recipient_email,
          name: recipient.recipient_name,
          stage: recipient.stage,
        });
        if (res?.delivered) {
          outcome = "SENT";
          sent += 1;
        }
      }
    } catch (error) {
      logger.warn(`[freemium-upsell] gönderilemedi: ${error.message}`);
    }

    try {
      await db`SELECT record_freemium_upsell_result(${recipient.recipient_id}, ${recipient.stage}, ${outcome})`;
    } catch (error) {
      logger.warn(`[freemium-upsell] sonuç kaydedilemedi: ${error.message}`);
    }
  }


        }
      }
    }
  }

  return { claimed: recipients.length, sent };
}

export function scheduleFreemiumUpsells({ logger = console } = {}) {
  const config = freemiumUpsellConfig();
  if (!config.enabled) return null;
  if (timer) return timer;

  const run = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      await deliverFreemiumUpsells({ config, logger });
    } catch (error) {
      logger.warn(`[freemium-upsell] döngü başarısız: ${error.message}`);
    } finally {
      inFlight = false;
    }
  };

  timer = setInterval(run, INTERVAL_MS);
  timer.unref?.();
  return timer;
}
