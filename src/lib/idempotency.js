import crypto from "node:crypto";
import { withUser } from "./db-context.js";

const KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const RETENTION_DAYS = 7;

export const isValidIdempotencyKey = (key) => typeof key === "string" && KEY_PATTERN.test(key);

export class IdempotencyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "IdempotencyError";
    this.code = code;
  }
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function idempotencyRequestHash(value) {
  return crypto.createHash("sha256").update(canonical(value)).digest("hex");
}

export async function claimIdempotencyRequest(userId, operation, key, request) {
  if (key === undefined || key === null || key === "") return null;
  if (!isValidIdempotencyKey(key)) {
    throw new IdempotencyError("IDEMPOTENCY_KEY_INVALID", "Idempotency-Key geçersiz");
  }

  const requestHash = idempotencyRequestHash(request);
  return withUser(userId, async (tx) => {
    await tx`
      DELETE FROM idempotency_requests
      WHERE user_id = ${userId} AND expires_at IS NOT NULL AND expires_at < NOW()
    `;

    const inserted = await tx`
      INSERT INTO idempotency_requests (user_id, operation, idempotency_key, request_hash)
      VALUES (${userId}, ${operation}, ${key}, ${requestHash})
      ON CONFLICT (user_id, operation, idempotency_key) DO NOTHING
      RETURNING idempotency_key
    `;
    if (inserted.length) return { key, operation };

    const [existing] = await tx`
      SELECT request_hash, state, response_status, response_body
      FROM idempotency_requests
      WHERE user_id = ${userId} AND operation = ${operation} AND idempotency_key = ${key}
      FOR UPDATE
    `;
    if (!existing || existing.request_hash !== requestHash) {
      throw new IdempotencyError("IDEMPOTENCY_KEY_REUSED", "Bu anahtar farklı bir istek için kullanılmış");
    }
    if (existing.state === "PROCESSING") {
      throw new IdempotencyError("IDEMPOTENCY_IN_PROGRESS", "Aynı istek hâlâ işleniyor; yeni anahtar kullanmadan tekrar deneyin");
    }
    return {
      replay: true,
      status: Number(existing.response_status),
      body: existing.response_body,
    };
  });
}

export async function completeIdempotencyRequest(userId, claim, status, body, failed = false) {
  if (!claim) return;
  await withUser(userId, (tx) => tx`
    UPDATE idempotency_requests
    SET state = ${failed ? "FAILED" : "COMPLETED"},
        response_status = ${status},
        response_body = ${JSON.stringify(body)}::text::jsonb,
        updated_at = NOW(),
        expires_at = NOW() + (${RETENTION_DAYS} * INTERVAL '1 day')
    WHERE user_id = ${userId}
      AND operation = ${claim.operation}
      AND idempotency_key = ${claim.key}
      AND state = 'PROCESSING'
  `);
}
