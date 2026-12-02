/**
 */
export const PM2_ACTIONS = Object.freeze(["restart", "reload", "stop", "start"]);
export const PM2_TIMEOUT_MS = 5000;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,127}$/;

export class Pm2ProxyError extends Error {
  constructor(code, status, message = code) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

  const token = String(env.PM2_BRIDGE_TOKEN || "").trim();
}

  const value = String(name ?? "");
  return value;
}

  return action;
}

export function validateLines(value) {
  if (value === undefined || value === null || value === "") return 200;
  const lines = Number(value);
  if (!Number.isInteger(lines) || lines < 1 || lines > 500) throw new Pm2ProxyError("PM2_INVALID_LINES", 400);
  return lines;
}

  let response;
  try {
      method,
      signal: AbortSignal.timeout(PM2_TIMEOUT_MS),
    });
  } catch {
    throw new Pm2ProxyError("PM2_BRIDGE_UNAVAILABLE", 503);
  }
  if (response.status === 404) throw new Pm2ProxyError("PM2_PROCESS_NOT_FOUND", 404);
  if (response.status === 400) throw new Pm2ProxyError("PM2_INVALID_REQUEST", 400);
  if (!response.ok) throw new Pm2ProxyError("PM2_BRIDGE_UNAVAILABLE", 503);
  try { return await response.json(); } catch { throw new Pm2ProxyError("PM2_BRIDGE_UNAVAILABLE", 503); }
}




/** Express yanıtı: köprü hatası → { status, code }. */
export function pm2ErrorResponse(res, error) {
  if (error instanceof Pm2ProxyError) return res.status(error.status).json({ status: error.code, code: error.code });
  console.error("[pm2] beklenmeyen hata:", error?.name);
  return res.status(500).json({ status: "PM2_FAILED", code: "PM2_FAILED" });
}
