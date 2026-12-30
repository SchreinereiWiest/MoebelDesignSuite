import type { ErrorRequestHandler } from "express";
import { errors, ServiceError } from "./contracts.js";

export const integrationErrors: ErrorRequestHandler = (error, _req, res, next) => {
  if (!(error instanceof ServiceError)) return next(error);
  if (error.retryAfter) res.set("Retry-After", String(error.retryAfter));
  const message = error.code === "RATE_LIMITED" ? "Das Integrationslimit wurde erreicht" : "Diese Integrationsfunktion ist derzeit nicht verfügbar";
  res.status(errors[error.code]).json({ error: message, code: error.code });
};
