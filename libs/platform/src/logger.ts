import pino, { type Logger } from "pino";

/** Structured JSON logs with secrets masked (Authorization, cookies, passwords, tokens, card data). */
export function createLogger(service: string, level = process.env.LOG_LEVEL ?? "info"): Logger {
  return pino({
    level,
    base: { service, env: process.env.NODE_ENV ?? "development" },
    timestamp: pino.stdTimeFunctions.isoTime,
    messageKey: "message",
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        'res.headers["set-cookie"]',
        "*.password",
        "*.newPassword",
        "*.token",
        "*.accessToken",
        "*.refreshToken",
        "*.refresh_token",
        "*.access_token",
        "*.client_secret",
        "*.paymentMethodToken",
      ],
      censor: "[REDACTED]",
    },
  });
}

export type { Logger };
