import express from "express";
import {
  SesFeedbackError, verifySnsMessage, confirmSnsSubscription, parseSesEvent,
} from "./ses-feedback.js";

export function createSesFeedbackRouter({ topicArn, store, verifyMessage = verifySnsMessage,
  confirmSubscription = confirmSnsSubscription, logger = console }) {
  const router = express.Router();
  router.post("/", express.text({ type: ["text/plain", "application/json"], limit: "300kb", inflate: false }), async (req, res) => {
    if (!topicArn) return res.status(503).json({ code: "SES_FEEDBACK_NOT_CONFIGURED" });
    try {
      if (typeof req.body !== "string") throw new SesFeedbackError("SNS_BODY_INVALID");
      let message;
      try { message = JSON.parse(req.body); } catch { throw new SesFeedbackError("SNS_BODY_INVALID"); }
      await verifyMessage(message, topicArn);
      if (message.Type === "SubscriptionConfirmation") {
        await confirmSubscription(message, topicArn);
        logger.info("[ses-feedback] trusted SNS subscription confirmed");
        return res.status(200).json({ status: "confirmed" });
      }
      const event = parseSesEvent(message, topicArn);
      if (!event) return res.status(200).json({ status: "ignored" });
      const inserted = await store.record(event);
      logger.info(`[ses-feedback] ${event.eventType}: ${inserted} new recipient events`);
      return res.status(200).json({ status: "accepted" });
    } catch (error) {
      const status = error instanceof SesFeedbackError ? error.status : 503;
      const code = error instanceof SesFeedbackError ? error.code : "SES_FEEDBACK_PERSIST_FAILED";
      // Do not log payloads, URLs (subscription tokens), headers, or SMTP content.
      logger.warn(`[ses-feedback] ${code}`);
      return res.status(status).json({ code });
    }
  });
  router.use((error, req, res, next) => {
    if (error?.type === "entity.too.large") return res.status(413).json({ code: "SNS_BODY_TOO_LARGE" });
    if (error?.status >= 400 && error.status < 500) return res.status(error.status).json({ code: "SNS_BODY_INVALID" });
    return next(error);
  });
  return router;
}
